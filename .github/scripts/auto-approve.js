'use strict';

/**
 * PluginIndex 自动审批分类器（由 .github/workflows/auto-approve.yml 调用）。
 *
 * 目标：只放行「不会改变插件从哪里下载、加载哪个程序、需要什么权限」的改动。
 *
 * 自动通过的白名单字段（可用仓库变量 AUTO_APPROVE_FIELDS 覆盖）：
 *   - version     版本号。下载地址由 repoOwner/repoName/downloadPath 拼接，
 *                 改 version 只会替换 downloadPath 里的 {version} 占位符，
 *                 指向的仍然是插件自己的仓库。
 *   - description 插件描述，只用于展示。
 *
 * 其余任何改动（id / url / repoOwner / repoName / downloadPath /
 * entranceAssembly / apiVersion / permissions / dependencies、新增或删除插件、
 * 修改工作流或仓库里的其它文件）一律转人工审核。
 *
 * 安全说明：
 *   - 工作流使用的是 pull_request_target，但始终 checkout 基线分支（main），
 *     绝不 checkout、也绝不执行 PR 里的代码；
 *   - PR 里的 YAML 只按纯文本读取和比较，不做 YAML 解析、不执行任何内容；
 *   - 这里刻意复刻 .github/workflows/gen-index.yml 的「顶层 key: value」解析方式，
 *     因为 index.json 就是那样生成的 —— 分类看到什么，最终产物就是什么。
 */

const PLUGIN_PATH_RE = /^index\/plugins\/([^/]+)\.yml$/;

// 现有条目的版本号有 1.4.0、1.0.1.0 这类形式，这里允许多段数字和预发布后缀。
const VERSION_RE = /^\d+(?:\.\d+)*(?:[-+][0-9A-Za-z][0-9A-Za-z.+-]*)?$/;

const MAX_FILE_BYTES = 64 * 1024;
const MAX_DESCRIPTION_LENGTH = 2000;

const COMMENT_MARKER = '<!-- plugin-index-auto-approve -->';
const DEFAULT_ALLOWED_FIELDS = ['version', 'description'];
const INDEX_WORKFLOW_ID = 'gen-index.yml';

function readOptions(env = process.env) {
  const rawFields = env.AUTO_APPROVE_FIELDS;
  const fields = String(rawFields == null ? DEFAULT_ALLOWED_FIELDS.join(',') : rawFields)
    .split(',')
    .map((field) => field.trim())
    .filter(Boolean);

  const isTrue = (value, fallback) => {
    if (value == null || String(value).trim() === '') return fallback;
    return String(value).trim().toLowerCase() !== 'false';
  };

  // GitHub 刚收到批准时可能还没重新计算可合并状态，合并失败后短暂等待再重试一次。
  const mergeRetryDelayMs = Number.parseInt(env.AUTO_APPROVE_MERGE_RETRY_DELAY_MS, 10);

  return {
    enabled: isTrue(env.AUTO_APPROVE_ENABLED, true),
    autoMerge: isTrue(env.AUTO_APPROVE_MERGE, true),
    allowedFields: fields.length > 0 ? fields : DEFAULT_ALLOWED_FIELDS.slice(),
    mergeRetryDelayMs: Number.isFinite(mergeRetryDelayMs) && mergeRetryDelayMs >= 0 ? mergeRetryDelayMs : 1500,
  };
}

/* ------------------------------------------------------------------ *
 * 纯文本解析 / 比较（不做 YAML 解析，行为与 gen-index.yml 保持一致）
 * ------------------------------------------------------------------ */

function splitLines(text) {
  return String(text == null ? '' : text)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/);
}

function stripTrailingWhitespace(line) {
  return line.replace(/[ \t]+$/u, '');
}

/**
 * 把文件拆成「顶层字段 -> 该字段占用的所有行」。
 *
 * 只有行首就是 `key:` 的行才算新字段（和 gen-index.yml 的 /^(\w+):/ 一致）：
 * 缩进行（比如 permissions 的列表项）会被归到上一个字段里。
 * 同名 key 出现多次时全部归入同一个字段，避免信息丢失。
 */
function parseTopLevelBlocks(text) {
  const blocks = new Map();
  let currentKey = null;

  for (const rawLine of splitLines(text)) {
    const line = stripTrailingWhitespace(rawLine);
    const match = /^([A-Za-z0-9_]+):/.exec(line);

    if (match) {
      currentKey = match[1];
      const existing = blocks.get(currentKey);
      if (existing) existing.push(line);
      else blocks.set(currentKey, [line]);
      continue;
    }

    // 空行不参与比较，避免纯格式调整被当成字段变更。
    if (currentKey && line !== '') blocks.get(currentKey).push(line);
  }

  return blocks;
}

function normalizedBlock(block) {
  if (!block || block.length === 0) return '';
  const lines = block.slice();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

function fieldText(block) {
  if (!block || block.length === 0) return '';
  return normalizedBlock(block).replace(/^[A-Za-z0-9_]+:[ \t]*/u, '').trim();
}

function diffBlocks(baseText, headText) {
  const base = parseTopLevelBlocks(baseText);
  const head = parseTopLevelBlocks(headText);
  const keys = new Set([...base.keys(), ...head.keys()]);
  const changed = [];

  for (const key of keys) {
    if (normalizedBlock(base.get(key)) !== normalizedBlock(head.get(key))) {
      changed.push(key);
    }
  }

  changed.sort();
  return { base, head, changed };
}

/* ------------------------------------------------------------------ *
 * 单个文件的判定
 * ------------------------------------------------------------------ */

function classifyFile({ path, status, baseText, headText, allowedFields }) {
  const reasons = [];
  const result = { path, status, ok: false, reasons, changes: [] };

  const pathMatch = PLUGIN_PATH_RE.exec(String(path == null ? '' : path));
  if (!pathMatch) {
    reasons.push(`\`${path}\` 不是 \`index/plugins/*.yml\` 插件条目，需要人工审核`);
    return result;
  }

  if (status !== 'modified') {
    const label =
      status === 'added'
        ? '新增插件条目'
        : status === 'deleted'
          ? '删除插件条目'
          : status === 'renamed'
            ? '重命名插件条目'
            : `变更类型为 ${status}`;
    reasons.push(`\`${path}\` ${label}，需要人工审核`);
    return result;
  }

  if (typeof baseText !== 'string' || typeof headText !== 'string') {
    reasons.push(`无法读取 \`${path}\` 的内容，需要人工审核`);
    return result;
  }

  if (Buffer.byteLength(baseText, 'utf8') > MAX_FILE_BYTES || Buffer.byteLength(headText, 'utf8') > MAX_FILE_BYTES) {
    reasons.push(`\`${path}\` 文件过大，需要人工审核`);
    return result;
  }

  const diff = diffBlocks(baseText, headText);
  const blocked = diff.changed.filter((field) => !allowedFields.includes(field));

  if (blocked.length > 0) {
    reasons.push(
      `\`${path}\` 修改了白名单之外的字段：${blocked.map((field) => `\`${field}\``).join('、')}`,
    );
  }

  // id 必须存在、必须和文件名一致，且不能变化（它是插件条目的唯一身份）。
  const filenameId = pathMatch[1];
  const baseId = fieldText(diff.base.get('id'));
  const headId = fieldText(diff.head.get('id'));

  if (!headId) {
    reasons.push(`\`${path}\` 缺少 id`);
  } else if (headId !== filenameId) {
    reasons.push(`\`${path}\` 的 id（${headId}）与文件名不一致`);
  }
  if (headId && baseId && headId !== baseId) {
    reasons.push(`\`${path}\` 的 id 发生变化`);
  }

  // version 会被拼进下载地址，必须是干净的数字版本号。
  const version = fieldText(diff.head.get('version'));
  if (!version) {
    reasons.push(`\`${path}\` 缺少 version`);
  } else if (/\s|\//u.test(version) || !VERSION_RE.test(version)) {
    reasons.push(`\`${path}\` 的 version「${version}」格式不合法`);
  }

  // description 只用于展示，但不能为空、也不能塞入超长内容。
  const description = fieldText(diff.head.get('description'));
  if (!description) {
    reasons.push(`\`${path}\` 缺少 description`);
  } else if (description.length > MAX_DESCRIPTION_LENGTH) {
    reasons.push(`\`${path}\` 的 description 过长（${description.length} 字符）`);
  } else if (/^[>|]/u.test(description)) {
    // gen-index.yml 只取行首字段的值，`description: >` 会把 ">" 原样写进 index.json。
    reasons.push(`\`${path}\` 的 description 使用了 YAML 多行写法，需要人工审核`);
  }

  for (const field of diff.changed) {
    result.changes.push({
      field,
      before: fieldText(diff.base.get(field)),
      after: fieldText(diff.head.get(field)),
    });
  }

  result.ok = reasons.length === 0;
  return result;
}

/* ------------------------------------------------------------------ *
 * 整个 PR 的判定
 * ------------------------------------------------------------------ */

async function evaluatePullRequest({ files, readBase, readHead, allowedFields }) {
  const list = Array.isArray(files) ? files : [];
  const entries = [];
  const reasons = [];

  if (list.length === 0) {
    reasons.push('这个 PR 没有改动任何文件');
  }

  for (const file of list) {
    const path = file.path || file.filename || '';
    const status = file.status || 'modified';
    const isPlugin = PLUGIN_PATH_RE.test(String(path));

    let baseText = null;
    let headText = null;

    if (isPlugin && status === 'modified') {
      baseText = await readBase(path);
      headText = await readHead(path);
    }

    const entry = classifyFile({ path, status, baseText, headText, allowedFields });
    entries.push(entry);
    reasons.push(...entry.reasons);
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    auto: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    entries,
  };
}

/* ------------------------------------------------------------------ *
 * GitHub API 辅助
 * ------------------------------------------------------------------ */

async function fetchFile(github, owner, repo, path, ref) {
  try {
    const { data } = await github.rest.repos.getContent({ owner, repo, path, ref });
    if (!data || Array.isArray(data) || data.type !== 'file') return null;
    // 超过 1 MB 的文件 API 不会返回 content，这种文件也不该出现在插件索引里。
    if (data.encoding !== 'base64' || typeof data.content !== 'string') return null;
    const buffer = Buffer.from(data.content, 'base64');
    if (buffer.length > MAX_FILE_BYTES) return null;
    return buffer.toString('utf8');
  } catch {
    return null;
  }
}

async function ensureApproved({ github, owner, repo, pr }) {
  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    owner,
    repo,
    pull_number: pr.number,
    per_page: 100,
  });

  const authorLogin = pr.user && pr.user.login;
  const alreadyApproved = reviews.some(
    (review) =>
      review.state === 'APPROVED' &&
      review.commit_id === pr.head.sha &&
      review.user &&
      review.user.login !== authorLogin,
  );

  if (alreadyApproved) return { approved: true, created: false };

  try {
    await github.rest.pulls.createReview({
      owner,
      repo,
      pull_number: pr.number,
      commit_id: pr.head.sha,
      event: 'APPROVE',
      body: '自动审批：本次改动只涉及版本号 / 描述等展示字段，不影响插件的来源仓库、入口程序与权限。',
    });
    return { approved: true, created: true };
  } catch (error) {
    return { approved: false, created: false, error };
  }
}

async function tryEnableAutoMerge(github, pullRequestId) {
  try {
    await github.graphql(
      `mutation ($pullRequestId: ID!) {
        enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
          clientMutationId
        }
      }`,
      { pullRequestId },
    );
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mergePullRequest({ github, owner, repo, pr, autoMerge, retryDelayMs = 1500 }) {
  if (!autoMerge) return { state: 'approved-only' };

  const MAX_ATTEMPTS = 2;
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      // 带上 sha 后，如果检查期间有人推了新提交，GitHub 会拒绝合并（409），
      // 这样自动合并的永远是刚刚检查过的那份内容。
      const { data } = await github.rest.pulls.merge({
        owner,
        repo,
        pull_number: pr.number,
        sha: pr.head.sha,
      });
      if (data && data.merged) return { state: 'merged' };
      return { state: 'not-merged', reason: 'GitHub 返回 merged=false' };
    } catch (error) {
      lastError = error;
      const status = error && error.status;
      // 409 是 head 在检查期间被更新，重试没有意义；405/422 可能是可合并状态尚未刷新，重试一次。
      const retryable = status === 405 || status === 422;
      // 刚批准时 GitHub 可能还没重新计算可合并状态，稍等后重试一次。
      if (!retryable || attempt === MAX_ATTEMPTS) break;
      await sleep(retryDelayMs);
    }
  }

  const status = lastError && lastError.status;
  if (status === 409) {
    return {
      state: 'head-changed',
      reason: '检查期间 PR 有了新提交，为避免合并未检查的内容，已停止自动合并；新提交会触发新一轮检查',
    };
  }
  if (status === 405 || status === 422) {
    if (await tryEnableAutoMerge(github, pr.node_id)) {
      return { state: 'auto-merge-enabled' };
    }
    return { state: 'not-merged', reason: `自动合并被拒绝（HTTP ${status}），可能违反分支保护规则` };
  }
  if (status === 403) {
    return { state: 'not-merged', reason: `没有合并权限（HTTP 403），请检查 Actions 的 Workflow permissions` };
  }
  return { state: 'not-merged', reason: `合并失败：${lastError && lastError.message}` };
}

async function dispatchIndexRebuild({ github, owner, repo, ref }) {
  try {
    await github.rest.actions.createWorkflowDispatch({
      owner,
      repo,
      workflow_id: INDEX_WORKFLOW_ID,
      ref,
    });
    return true;
  } catch {
    return false;
  }
}

async function upsertComment({ github, owner, repo, issueNumber, body }) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: issueNumber,
    per_page: 100,
  });

  const existing = comments.find(
    (comment) => typeof comment.body === 'string' && comment.body.includes(COMMENT_MARKER),
  );

  if (existing) {
    await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
    return false;
  }

  await github.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
  return true;
}

/* ------------------------------------------------------------------ *
 * 评论内容
 * ------------------------------------------------------------------ */

function mdCell(value) {
  return String(value == null ? '' : value)
    .replace(/\|/gu, '\\|')
    .replace(/\r?\n/gu, ' ')
    .replace(/`/gu, '');
}

function truncate(value, limit) {
  const text = String(value == null ? '' : value).trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function describeChanges(decision) {
  const lines = [];
  for (const entry of decision.entries) {
    if (!entry.changes || entry.changes.length === 0) continue;
    for (const change of entry.changes) {
      if (change.field === 'version') {
        lines.push(`- \`${entry.path}\`：\`version\` \`${mdCell(change.before)}\` → \`${mdCell(change.after)}\``);
      } else {
        lines.push(`- \`${entry.path}\`：\`${change.field}\` 已更新为「${mdCell(truncate(change.after, 80))}」`);
      }
    }
  }
  return lines;
}

function mergeStateText(mergeState) {
  switch (mergeState.state) {
    case 'merged':
      return '已自动批准并合并，插件索引正在重新生成。';
    case 'auto-merge-enabled':
      return '已自动批准，并已开启自动合并（等待分支保护 / 必需检查通过后自动合并）。';
    case 'approved-only':
      return '已自动批准（仓库变量关闭了自动合并），请维护者手动合并。';
    default:
      return `已自动批准，但暂时无法自动合并（${mergeState.reason || '未知原因'}），请维护者手动合并。`;
  }
}

function buildComment({ decision, mergeState, approvalError, indexRebuildDispatched }) {
  const lines = [COMMENT_MARKER];

  if (decision.auto) {
    lines.push('### ✅ 自动通过', '');
    lines.push('本次 PR 只修改了自动审批白名单内的字段：`version`（版本号）、`description`（插件描述）。');
    lines.push('这两个字段不会改变插件的来源仓库、入口程序、依赖或权限，因此由工作流自动批准。', '');

    const changeLines = describeChanges(decision);
    if (changeLines.length > 0) {
      lines.push('变更内容：', '', ...changeLines, '');
    }

    lines.push(mergeStateText(mergeState), '');

    if (mergeState.state === 'merged' && !indexRebuildDispatched) {
      lines.push('> ⚠️ 索引重建任务没有触发成功，`index.json` 会在下一次定时任务或下次 push 时更新。', '');
    }
    if (approvalError) {
      lines.push(
        `> ⚠️ 工作流未能添加批准：${truncate(approvalError.message, 200)}`,
        '> 如果 PR 一直处于未批准状态，请在仓库 **Settings → Actions → General → Workflow permissions** 中勾选 **Allow GitHub Actions to create and approve pull requests**。',
        '',
      );
    }
  } else {
    lines.push('### ⏸ 需要人工审核', '');
    lines.push('自动审批只允许修改 `version` / `description` 这两个字段，其余改动会影响插件的下载来源或加载行为，需要维护者确认。', '');
    lines.push('未自动通过的原因：', '', ...decision.reasons.map((reason) => `- ${reason}`), '');
  }

  return lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * workflow_run 触发时，找到本次检查对应的 PR。
 *
 * 只读分类工作流（auto-approve-classifier.yml）完成后，本工作流被触发；
 * 这里通过 run 的 head SHA 定位 PR，并确认 PR 当前最新提交仍是该 SHA——
 * 若期间有新的 push，则跳过本次自动审批，交给下一次分类触发重新检查。
 *
 * @returns {Promise<{pr?: object, skip?: string}>}
 */
async function resolveWorkflowRunPullRequest({ github, context, info, warn }) {
  const { owner, repo } = context.repo;
  const run = context.payload.workflow_run;
  if (run.event !== 'pull_request') {
    info(`workflow_run 的来源事件是 ${run.event}，只处理 pull_request，跳过自动审批。`);
    return { skip: 'not-a-pull-request-run' };
  }

  const headSha = run.head_sha;
  const candidates = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  let match = candidates.find((item) => item && item.head && item.head.sha === headSha) || null;

  if (!match) {
    // fork PR 的 pull_requests 列表可能为空，且 head 提交属于 fork、不在本仓库，
    // 因此在开放 PR 中按 head SHA 查找。
    try {
      const openPullRequests = await github.paginate(github.rest.pulls.list, {
        owner,
        repo,
        state: 'open',
        per_page: 100,
      });
      match =
        openPullRequests.find(
          (item) => item && item.state === 'open' && !item.merged_at && item.head && item.head.sha === headSha,
        ) || null;
    } catch (error) {
      warn(`查找关联 PR 失败：${error && error.message}`);
      return { skip: 'pull-request-not-found' };
    }
  }

  if (!match) {
    info(`提交 ${String(headSha).slice(0, 7)} 没有对应的开放 PR，跳过自动审批。`);
    return { skip: 'no-associated-pr' };
  }

  try {
    const { data } = await github.rest.pulls.get({ owner, repo, pull_number: match.number });
    if (!data || data.state !== 'open' || data.merged_at) {
      info(`PR #${match.number} 已关闭或已合并，跳过自动审批。`);
      return { skip: 'pr-not-open' };
    }
    if (!data.head || data.head.sha !== headSha) {
      info(`PR #${match.number} 的最新提交已变化，跳过本次自动审批（新的 push 会再次触发检查）。`);
      return { skip: 'head-changed' };
    }
    info(`workflow_run 触发：检查 PR #${match.number}（${data.title}）`);
    return { pr: data };
  } catch (error) {
    warn(`读取 PR #${match.number} 失败：${error && error.message}`);
    return { skip: 'pull-request-not-found' };
  }
}

async function main({ github, context, core, options }) {
  const opts = { ...readOptions(), ...(options || {}) };
  const info = (message) => (core ? core.info(message) : console.log(message));
  const warn = (message) => (core ? core.warning(message) : console.warn(message));

  const { owner, repo } = context.repo;
  let pr = context && context.payload ? context.payload.pull_request : null;

  if (!pr && context && context.payload && context.payload.workflow_run) {
    const resolved = await resolveWorkflowRunPullRequest({ github, context, info, warn });
    if (resolved.skip) {
      return { action: 'skipped', reason: resolved.skip };
    }
    pr = resolved.pr;
  }

  if (!pr) {
    // workflow_dispatch：允许手动指定 PR 编号，给工作流上线前就存在的 PR 补跑。
    const inputs = (context && context.payload && context.payload.inputs) || {};
    const rawNumber = String(inputs.pr_number == null ? '' : inputs.pr_number).trim();
    if (!/^\d+$/u.test(rawNumber)) {
      info('当前事件不是 pull_request，也没有指定有效的 pr_number，跳过自动审批。');
      return { action: 'skipped', reason: 'not-a-pull-request' };
    }
    const prNumber = Number(rawNumber);
    try {
      const { data } = await github.rest.pulls.get({ owner, repo, pull_number: prNumber });
      pr = data;
      info(`手动触发：检查 PR #${prNumber}（${pr.title}）`);
    } catch (error) {
      warn(`读取 PR #${prNumber} 失败：${error && error.message}`);
      return { action: 'skipped', reason: 'pull-request-not-found' };
    }
  }

  if (pr.user && pr.user.type === 'Bot') {
    info('PR 由机器人创建，跳过自动审批。');
    return { action: 'skipped', reason: 'author-is-bot' };
  }
  if (!opts.enabled) {
    info('AUTO_APPROVE_ENABLED=false，自动审批已关闭。');
    return { action: 'skipped', reason: 'disabled' };
  }
  if (pr.draft) {
    info('草稿 PR，跳过自动审批。');
    return { action: 'skipped', reason: 'draft' };
  }
  if (pr.state !== 'open') {
    info(`PR 状态为 ${pr.state}，跳过自动审批。`);
    return { action: 'skipped', reason: 'not-open' };
  }
  if (!pr.head || !pr.head.repo) {
    info('无法访问 PR head 仓库，跳过自动审批。');
    return { action: 'skipped', reason: 'head-repo-unavailable' };
  }

  if (!pr.base || pr.base.ref !== 'main') {
    info('PR 的目标分支不是 main，跳过自动审批。');
    return { action: 'skipped', reason: 'base-branch' };
  }

  const headRepo = pr.head.repo;

  info(`检查 PR #${pr.number}：${pr.title}`);

  const files = await github.paginate(github.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number: pr.number,
    per_page: 100,
  });

  const decision = await evaluatePullRequest({
    files: files.map((file) => ({ path: file.filename, status: file.status })),
    allowedFields: opts.allowedFields,
    readBase: (path) => fetchFile(github, owner, repo, path, pr.base.sha),
    readHead: (path) => fetchFile(github, headRepo.owner.login, headRepo.name, path, pr.head.sha),
  });

  info(`改动文件 ${files.length} 个，自动通过：${decision.auto ? '是' : '否'}`);
  if (!decision.auto) {
    for (const reason of decision.reasons) info(`- ${reason}`);
  }

  let approval = { approved: false, created: false };
  let mergeState = { state: 'skipped' };
  let indexRebuildDispatched = false;

  if (decision.auto) {
    approval = await ensureApproved({ github, owner, repo, pr });
    if (approval.approved) {
      info(approval.created ? '已添加自动批准。' : 'PR 已有当前提交上的批准，跳过重复批准。');
    } else {
      warn(`添加批准失败：${approval.error && approval.error.message}`);
    }

    mergeState = await mergePullRequest({
      github,
      owner,
      repo,
      pr,
      autoMerge: opts.autoMerge,
      retryDelayMs: opts.mergeRetryDelayMs,
    });
    info(`合并状态：${mergeState.state}${mergeState.reason ? `（${mergeState.reason}）` : ''}`);

    if (mergeState.state === 'merged') {
      // 用 GITHUB_TOKEN 合并产生的 push 不会触发新的 workflow（除 workflow_dispatch 外），
      // 所以这里显式重建一次 index.json。
      indexRebuildDispatched = await dispatchIndexRebuild({
        github,
        owner,
        repo,
        ref: pr.base.ref,
      });
      if (!indexRebuildDispatched) warn('触发索引重建失败，index.json 可能会延迟更新。');
    }
  }

  const commentBody = buildComment({
    decision,
    mergeState,
    approvalError: approval.error,
    indexRebuildDispatched,
  });

  try {
    await upsertComment({ github, owner, repo, issueNumber: pr.number, body: commentBody });
  } catch (error) {
    warn(`写入评论失败：${error && error.message}`);
  }

  return {
    action: decision.auto ? 'auto-approved' : 'needs-review',
    merged: mergeState.state === 'merged',
    mergeState: mergeState.state,
    approved: approval.approved,
    reasons: decision.reasons,
  };
}

module.exports = {
  main,
  resolveWorkflowRunPullRequest,
  readOptions,
  parseTopLevelBlocks,
  diffBlocks,
  classifyFile,
  evaluatePullRequest,
  buildComment,
  fetchFile,
  mergePullRequest,
  ensureApproved,
  tryEnableAutoMerge,
  dispatchIndexRebuild,
  upsertComment,
  VERSION_RE,
  COMMENT_MARKER,
};
