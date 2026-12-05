'use strict';

/**
 * auto-approve.js 的本地测试：
 *   node --test .github/scripts/auto-approve.test.js
 *
 * 只覆盖分类逻辑和 GitHub API 调用顺序，不连接真实 GitHub。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  readOptions,
  parseTopLevelBlocks,
  diffBlocks,
  classifyFile,
  evaluatePullRequest,
  main,
  COMMENT_MARKER,
} = require('./auto-approve.js');

const PLUGIN_PATH = 'index/plugins/com.example.plugin.yml';

const DEFAULT_FIELDS = [
  ['id', 'com.example.plugin'],
  ['name', '示例插件'],
  ['version', '1.0.0'],
  ['description', '一个用来测试的示例插件'],
  ['author', 'example'],
  ['entranceAssembly', 'Example.Plugin.dll'],
  ['apiVersion', '1.0.0'],
  ['url', 'https://github.com/example/plugin'],
  ['repoOwner', 'example'],
  ['repoName', 'plugin'],
  ['downloadPath', 'releases/download/v{version}/com.example.plugin.icpx'],
  ['readmePath', 'README.md'],
  ['iconPath', '""'],
  ['dependencies', '[]'],
];

function pluginYaml(overrides = {}, options = {}) {
  const values = new Map(DEFAULT_FIELDS.map(([key, value]) => [key, value]));
  for (const [key, value] of Object.entries(overrides)) values.set(key, value);
  for (const key of options.drop || []) values.delete(key);

  const lines = [...values.entries()].map(([key, value]) => `${key}: ${value}`);
  return lines.join('\n') + '\n';
}

function classify(overrides = {}, options = {}) {
  return classifyFile({
    path: options.path || PLUGIN_PATH,
    status: options.status || 'modified',
    baseText: pluginYaml(),
    headText: pluginYaml(overrides),
    allowedFields: options.allowedFields || ['version', 'description'],
  });
}

/* ------------------------------------------------------------------ *
 * 解析 / 比较
 * ------------------------------------------------------------------ */

test('parseTopLevelBlocks 把缩进行归入上一个顶层字段', () => {
  const blocks = parseTopLevelBlocks(
    'id: com.example.plugin\npermissions:\n  - Network\n  - Canvas\ndependencies: []\n',
  );

  assert.deepEqual(blocks.get('permissions'), ['permissions:', '  - Network', '  - Canvas']);
  assert.deepEqual(blocks.get('dependencies'), ['dependencies: []']);
});

test('diffBlocks 只报告真正变化的顶层字段', () => {
  const diff = diffBlocks(pluginYaml(), pluginYaml({ version: '1.1.0' }));
  assert.deepEqual(diff.changed, ['version']);
});

test('CRLF、BOM、行尾空格不会被当成字段变更', () => {
  const base = pluginYaml();
  const head = `\uFEFF${base.replace(/\n/gu, '\r\n').replace('version: 1.0.0', 'version: 1.0.0   ')}`;

  assert.deepEqual(diffBlocks(base, head).changed, []);
});

/* ------------------------------------------------------------------ *
 * 单文件判定
 * ------------------------------------------------------------------ */

test('只改版本号 -> 自动通过，并记录版本变化', () => {
  const result = classify({ version: '2.0.0' });

  assert.equal(result.ok, true);
  assert.deepEqual(
    result.changes.map((change) => [change.field, change.before, change.after]),
    [['version', '1.0.0', '2.0.0']],
  );
});

test('只改描述 -> 自动通过', () => {
  const result = classify({ description: '新的描述，支持更多功能' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.changes.map((change) => change.field), ['description']);
});

test('四段版本号和预发布版本号都允许', () => {
  assert.equal(classify({ version: '1.0.1.0' }).ok, true);
  assert.equal(classify({ version: '2.0.0-beta.1' }).ok, true);
});

test('修改 name 需要人工审核', () => {
  const result = classify({ name: '新名字' });
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /白名单之外的字段.*name/u);
});

test('修改 downloadPath 需要人工审核', () => {
  const result = classify({ downloadPath: 'releases/download/v{version}/other.icpx' });
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /downloadPath/u);
});

test('修改 repoOwner / entranceAssembly 需要人工审核', () => {
  assert.equal(classify({ repoOwner: 'attacker' }).ok, false);
  assert.equal(classify({ entranceAssembly: 'Evil.dll' }).ok, false);
});

test('新增、删除、重命名插件条目都需要人工审核', () => {
  const added = classifyFile({
    path: PLUGIN_PATH,
    status: 'added',
    baseText: null,
    headText: pluginYaml(),
    allowedFields: ['version', 'description'],
  });
  const deleted = classifyFile({
    path: PLUGIN_PATH,
    status: 'deleted',
    baseText: pluginYaml(),
    headText: null,
    allowedFields: ['version', 'description'],
  });
  const renamed = classifyFile({
    path: PLUGIN_PATH,
    status: 'renamed',
    baseText: pluginYaml(),
    headText: pluginYaml(),
    allowedFields: ['version', 'description'],
  });

  assert.equal(added.ok, false);
  assert.equal(deleted.ok, false);
  assert.equal(renamed.ok, false);
});

test('修改非插件文件（工作流、README 等）需要人工审核', () => {
  const result = classifyFile({
    path: '.github/workflows/auto-approve.yml',
    status: 'modified',
    baseText: 'a',
    headText: 'b',
    allowedFields: ['version', 'description'],
  });

  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /不是 `index\/plugins\/\*\.yml`/u);
});

test('id 与文件名不一致需要人工审核', () => {
  const result = classifyFile({
    path: 'index/plugins/com.example.plugin.yml',
    status: 'modified',
    baseText: pluginYaml({ id: 'com.other.plugin' }),
    headText: pluginYaml({ id: 'com.other.plugin', version: '1.0.1' }),
    allowedFields: ['version', 'description'],
  });

  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /与文件名不一致/u);
});

test('版本号格式不合法需要人工审核', () => {
  assert.equal(classify({ version: '1.2.3 ; whoami' }).ok, false);
  assert.equal(classify({ version: 'v1.2.3' }).ok, false);
  assert.equal(classify({ version: '../../evil' }).ok, false);
});

test('描述过长需要人工审核', () => {
  const result = classify({ description: '很'.repeat(2001) });
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /description 过长/u);
});

test('描述使用 YAML 多行写法需要人工审核', () => {
  const result = classify({ description: '>' });
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /YAML 多行写法/u);
});

test('描述块下面的缩进行属于描述文本，不影响判定', () => {
  const base = pluginYaml();
  const head = pluginYaml().replace('description: 一个用来测试的示例插件\n', 'description: 一个用来测试的示例插件\n  downloadPath: 这不是顶层字段\n');

  const result = classifyFile({
    path: PLUGIN_PATH,
    status: 'modified',
    baseText: base,
    headText: head,
    allowedFields: ['version', 'description'],
  });

  // gen-index.yml 只看行首的 key:，缩进行不会进入 index.json。
  assert.equal(result.ok, true);
  assert.deepEqual(result.changes.map((change) => change.field), ['description']);
});

test('文件无法读取（例如超过 1MB）需要人工审核', () => {
  const result = classifyFile({
    path: PLUGIN_PATH,
    status: 'modified',
    baseText: null,
    headText: pluginYaml(),
    allowedFields: ['version', 'description'],
  });

  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /无法读取/u);
});

/* ------------------------------------------------------------------ *
 * 整个 PR
 * ------------------------------------------------------------------ */

test('多个文件全部只改白名单字段 -> 自动通过', async () => {
  const secondPath = 'index/plugins/com.example.second.yml';
  const second = pluginYaml({ id: 'com.example.second' });

  const decision = await evaluatePullRequest({
    files: [
      { path: PLUGIN_PATH, status: 'modified' },
      { path: secondPath, status: 'modified' },
    ],
    allowedFields: ['version', 'description'],
    readBase: async (path) => (path === PLUGIN_PATH ? pluginYaml() : second),
    readHead: async (path) =>
      path === PLUGIN_PATH ? pluginYaml({ version: '1.1.0' }) : second.replace('version: 1.0.0', 'version: 1.1.0'),
  });

  assert.equal(decision.auto, true);
  assert.deepEqual(decision.reasons, []);
});

test('只要有一个文件改了非白名单字段就转人工审核', async () => {
  const decision = await evaluatePullRequest({
    files: [{ path: PLUGIN_PATH, status: 'modified' }],
    allowedFields: ['version', 'description'],
    readBase: async () => pluginYaml(),
    readHead: async () => pluginYaml({ version: '1.1.0', url: 'https://github.com/attacker/plugin' }),
  });

  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join('\n'), /url/u);
});

test('没有改动文件的 PR 需要人工审核', async () => {
  const decision = await evaluatePullRequest({
    files: [],
    allowedFields: ['version', 'description'],
    readBase: async () => null,
    readHead: async () => null,
  });

  assert.equal(decision.auto, false);
});

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

test('readOptions 读取仓库变量并提供默认值', () => {
  assert.deepEqual(readOptions({}), {
    enabled: true,
    autoMerge: true,
    allowedFields: ['version', 'description'],
    mergeRetryDelayMs: 1500,
  });

  assert.equal(readOptions({ AUTO_APPROVE_ENABLED: 'false' }).enabled, false);
  assert.equal(readOptions({ AUTO_APPROVE_MERGE: 'false' }).autoMerge, false);
  assert.deepEqual(readOptions({ AUTO_APPROVE_FIELDS: 'version, name' }).allowedFields, ['version', 'name']);
  assert.equal(readOptions({ AUTO_APPROVE_MERGE_RETRY_DELAY_MS: '0' }).mergeRetryDelayMs, 0);
  assert.equal(readOptions({ AUTO_APPROVE_MERGE_RETRY_DELAY_MS: 'abc' }).mergeRetryDelayMs, 1500);
});

/* ------------------------------------------------------------------ *
 * main() 集成测试（假的 GitHub 客户端）
 * ------------------------------------------------------------------ */

function createCore() {
  const logs = [];
  return {
    logs,
    info: (message) => logs.push(['info', message]),
    warning: (message) => logs.push(['warning', message]),
  };
}

function createContext({ headSha = 'head-sha', baseSha = 'base-sha' } = {}) {
  return {
    repo: { owner: 'InkCanvasForClass', repo: 'PluginIndex' },
    payload: {
      pull_request: {
        number: 21,
        title: '更新版本号',
        state: 'open',
        draft: false,
        node_id: 'PR_node_1',
        user: { login: 'contributor', type: 'User' },
        head: {
          sha: headSha,
          ref: 'patch-1',
          repo: { owner: { login: 'contributor' }, name: 'PluginIndex' },
        },
        base: {
          sha: baseSha,
          ref: 'main',
          repo: { owner: { login: 'InkCanvasForClass' }, name: 'PluginIndex' },
        },
      },
    },
  };
}

function workflowRunContext({ headSha = 'head-sha', event = 'pull_request', prs = [] } = {}) {
  return {
    repo: { owner: 'InkCanvasForClass', repo: 'PluginIndex' },
    payload: {
      workflow_run: {
        event,
        head_sha: headSha,
        pull_requests: prs,
      },
    },
  };
}

function pullRequestData(overrides = {}) {
  return {
    number: 21,
    title: '更新版本号',
    state: 'open',
    draft: false,
    node_id: 'PR_node_1',
    user: { login: 'contributor', type: 'User' },
    head: {
      sha: 'head-sha',
      ref: 'patch-1',
      repo: { owner: { login: 'contributor' }, name: 'PluginIndex' },
    },
    base: {
      sha: 'base-sha',
      ref: 'main',
      repo: { owner: { login: 'InkCanvasForClass' }, name: 'PluginIndex' },
    },
    ...overrides,
  };
}

function createFakeGithub({
  files = [],
  baseFiles = {},
  headFiles = {},
  reviews = [],
  comments = [],
  pullRequest = null,
  openPulls = [],
  mergeError = null,
  mergeErrors = [],
  dispatchError = null,
} = {}) {
  const calls = [];

  const github = {
    paginate: async (method, params) => (await method(params)).data,
    rest: {
      pulls: {
        list: async (params) => {
          calls.push(['listPulls', params]);
          return { data: openPulls };
        },
        get: async (params) => {
          calls.push(['getPull', params]);
          if (!pullRequest) {
            const error = new Error('Not Found');
            error.status = 404;
            throw error;
          }
          return { data: pullRequest };
        },
        listFiles: async (params) => {
          calls.push(['listFiles', params]);
          return { data: files };
        },
        listReviews: async (params) => {
          calls.push(['listReviews', params]);
          return { data: reviews };
        },
        createReview: async (params) => {
          calls.push(['createReview', params]);
          return { data: {} };
        },
        merge: async (params) => {
          calls.push(['merge', params]);
          if (mergeErrors.length > 0) throw mergeErrors.shift();
          if (mergeError) throw mergeError;
          return { data: { merged: true } };
        },
      },
      repos: {
        getContent: async ({ path, ref }) => {
          const source = ref === 'base-sha' ? baseFiles : headFiles;
          const text = source[path];
          if (typeof text !== 'string') {
            const error = new Error('Not Found');
            error.status = 404;
            throw error;
          }
          return {
            data: {
              type: 'file',
              encoding: 'base64',
              content: Buffer.from(text, 'utf8').toString('base64'),
            },
          };
        },
      },
      issues: {
        listComments: async (params) => {
          calls.push(['listComments', params]);
          return { data: comments };
        },
        createComment: async (params) => {
          calls.push(['createComment', params]);
          return { data: {} };
        },
        updateComment: async (params) => {
          calls.push(['updateComment', params]);
          return { data: {} };
        },
      },
      actions: {
        createWorkflowDispatch: async (params) => {
          calls.push(['dispatch', params]);
          if (dispatchError) throw dispatchError;
          return { data: {} };
        },
      },
    },
    graphql: async (query, variables) => {
      calls.push(['graphql', variables]);
      return {};
    },
  };

  return { github, calls };
}

function callNames(calls) {
  return calls.map(([name]) => name);
}

test('main：只改版本号/描述 -> 批准、合并、触发索引重建、留言', async () => {
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '2.0.0', description: '更新后的描述' }) },
  });
  const core = createCore();

  const result = await main({
    github,
    context: createContext(),
    core,
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'auto-approved');
  assert.equal(result.merged, true);
  assert.deepEqual(callNames(calls), [
    'listFiles',
    'listReviews',
    'createReview',
    'merge',
    'dispatch',
    'listComments',
    'createComment',
  ]);

  const dispatch = calls.find(([name]) => name === 'dispatch')[1];
  assert.equal(dispatch.workflow_id, 'gen-index.yml');
  assert.equal(dispatch.ref, 'main');

  const review = calls.find(([name]) => name === 'createReview')[1];
  assert.equal(review.commit_id, 'head-sha');
  const mergeCall = calls.find(([name]) => name === 'merge')[1];
  assert.equal(mergeCall.sha, 'head-sha');

  const comment = calls.find(([name]) => name === 'createComment')[1].body;
  assert.ok(comment.includes(COMMENT_MARKER));
  assert.match(comment, /✅ 自动通过/u);
  assert.match(comment, /`1\.0\.0` → `2\.0\.0`/u);
});

test('main：改了 downloadPath -> 不批准、不合并，留言要求人工审核', async () => {
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: {
      [PLUGIN_PATH]: pluginYaml({ downloadPath: 'releases/download/v{version}/other.icpx' }),
    },
  });

  const result = await main({
    github,
    context: createContext(),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'needs-review');
  assert.equal(result.merged, false);
  assert.ok(!callNames(calls).includes('createReview'));
  assert.ok(!callNames(calls).includes('merge'));
  assert.ok(!callNames(calls).includes('dispatch'));

  const comment = calls.find(([name]) => name === 'createComment')[1].body;
  assert.match(comment, /⏸ 需要人工审核/u);
  assert.match(comment, /downloadPath/u);
});

test('main：AUTO_APPROVE_MERGE=false 时只批准不合并', async () => {
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '1.0.1' }) },
  });

  const result = await main({
    github,
    context: createContext(),
    core: createCore(),
    options: { enabled: true, autoMerge: false, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.mergeState, 'approved-only');
  assert.ok(callNames(calls).includes('createReview'));
  assert.ok(!callNames(calls).includes('merge'));

  const comment = calls.find(([name]) => name === 'createComment')[1].body;
  assert.match(comment, /手动合并/u);
});

test('main：已有当前提交上的批准时不重复批准', async () => {
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '1.0.1' }) },
    reviews: [{ state: 'APPROVED', commit_id: 'head-sha', user: { login: 'maintainer' } }],
  });

  await main({
    github,
    context: createContext(),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.ok(!callNames(calls).includes('createReview'));
  assert.ok(callNames(calls).includes('merge'));
});

test('main：合并被分支保护拒绝时尝试开启自动合并', async () => {
  const mergeError = Object.assign(new Error('Required status check is expected.'), { status: 405 });
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '1.0.1' }) },
    mergeError,
  });

  const result = await main({
    github,
    context: createContext(),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'], mergeRetryDelayMs: 0 },
  });

  assert.equal(result.mergeState, 'auto-merge-enabled');
  assert.ok(callNames(calls).includes('graphql'));

  const comment = calls.find(([name]) => name === 'createComment')[1].body;
  assert.match(comment, /自动合并/u);
});

test('main：检查期间 head 变化（409）时不重试、不开启自动合并', async () => {
  const mergeErrors = [Object.assign(new Error('Head branch was modified.'), { status: 409 })];
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '1.0.1' }) },
    mergeErrors,
  });

  const result = await main({
    github,
    context: createContext(),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'], mergeRetryDelayMs: 0 },
  });

  assert.equal(result.mergeState, 'head-changed');
  assert.equal(callNames(calls).filter((name) => name === 'merge').length, 1);
  assert.ok(!callNames(calls).includes('graphql'));
  const comment = calls.find(([name]) => name === 'createComment')[1].body;
  assert.match(comment, /新提交/u);
});

test('main：合并失败一次后重试成功', async () => {
  const mergeErrors = [Object.assign(new Error('Pull request is not mergeable'), { status: 405 })];
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '1.0.1' }) },
    mergeErrors,
  });

  const result = await main({
    github,
    context: createContext(),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'], mergeRetryDelayMs: 0 },
  });

  assert.equal(result.mergeState, 'merged');
  assert.equal(callNames(calls).filter((name) => name === 'merge').length, 2);
  assert.ok(!callNames(calls).includes('graphql'));
});

test('main：索引重建触发失败时只是警告，不影响合并结果', async () => {
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '1.0.1' }) },
    dispatchError: new Error('Resource not accessible by integration'),
  });
  const core = createCore();

  const result = await main({
    github,
    context: createContext(),
    core,
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.merged, true);
  assert.ok(core.logs.some(([level, message]) => level === 'warning' && /索引重建/u.test(message)));

  const comment = calls.find(([name]) => name === 'createComment')[1].body;
  assert.match(comment, /索引重建任务没有触发成功/u);
});

test('main：已有本工作流的留言时更新而不是重复新建', async () => {
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '1.0.1' }) },
    comments: [{ id: 123, body: `${COMMENT_MARKER}\n旧内容` }],
  });

  await main({
    github,
    context: createContext(),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.ok(callNames(calls).includes('updateComment'));
  assert.ok(!callNames(calls).includes('createComment'));
});

test('main：AUTO_APPROVE_ENABLED=false 时什么都不做', async () => {
  const { github, calls } = createFakeGithub({
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
  });

  const result = await main({
    github,
    context: createContext(),
    core: createCore(),
    options: { enabled: false, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'skipped');
  assert.deepEqual(calls, []);
});

test('main：workflow_dispatch 指定 PR 编号时补跑并自动合并', async () => {
  const { github, calls } = createFakeGithub({
    pullRequest: pullRequestData(),
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '2.0.0' }) },
  });

  const result = await main({
    github,
    context: {
      repo: { owner: 'InkCanvasForClass', repo: 'PluginIndex' },
      payload: { inputs: { pr_number: '21' } },
    },
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'auto-approved');
  assert.equal(result.merged, true);
  assert.equal(callNames(calls)[0], 'getPull');
  assert.equal(calls.find(([name]) => name === 'getPull')[1].pull_number, 21);
});

test('main：workflow_dispatch 的 PR 编号无效时跳过', async () => {
  const { github, calls } = createFakeGithub();

  const result = await main({
    github,
    context: {
      repo: { owner: 'InkCanvasForClass', repo: 'PluginIndex' },
      payload: { inputs: { pr_number: '21; rm -rf /' } },
    },
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'skipped');
  assert.deepEqual(calls, []);
});

test('main：workflow_dispatch 指定的 PR 已关闭时跳过', async () => {
  const { github, calls } = createFakeGithub({
    pullRequest: pullRequestData({ state: 'closed' }),
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
  });

  const result = await main({
    github,
    context: {
      repo: { owner: 'InkCanvasForClass', repo: 'PluginIndex' },
      payload: { inputs: { pr_number: '21' } },
    },
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'skipped');
  assert.ok(!callNames(calls).includes('merge'));
  assert.ok(!callNames(calls).includes('createReview'));
});

test('main：草稿 PR 跳过', async () => {
  const { github, calls } = createFakeGithub({ files: [] });
  const context = createContext();
  context.payload.pull_request.draft = true;

  const result = await main({
    github,
    context,
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'skipped');
  assert.deepEqual(calls, []);
});

test('main：workflow_run 触发时检查对应 PR 并自动合并', async () => {
  const { github, calls } = createFakeGithub({
    pullRequest: pullRequestData(),
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '2.0.0' }) },
  });

  const result = await main({
    github,
    context: workflowRunContext({ prs: [{ number: 21, head: { sha: 'head-sha' } }] }),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'auto-approved');
  assert.equal(result.merged, true);
  assert.equal(callNames(calls)[0], 'getPull');
  assert.equal(calls.find(([name]) => name === 'getPull')[1].pull_number, 21);
});

test('main：workflow_run 的 pull_requests 为空时在开放 PR 中查找', async () => {
  const { github, calls } = createFakeGithub({
    pullRequest: pullRequestData(),
    openPulls: [pullRequestData()],
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
    baseFiles: { [PLUGIN_PATH]: pluginYaml() },
    headFiles: { [PLUGIN_PATH]: pluginYaml({ version: '2.0.0' }) },
  });

  const result = await main({
    github,
    context: workflowRunContext({ prs: [] }),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'auto-approved');
  assert.equal(result.merged, true);
  assert.equal(callNames(calls)[0], 'listPulls');
  assert.equal(calls.find(([name]) => name === 'listPulls')[1].state, 'open');
});

test('main：workflow_run 的最新提交与 PR 当前提交不一致时跳过', async () => {
  const { github, calls } = createFakeGithub({
    pullRequest: pullRequestData({
      head: { sha: 'newer-sha', ref: 'patch-1', repo: { owner: { login: 'contributor' }, name: 'PluginIndex' } },
    }),
    files: [{ filename: PLUGIN_PATH, status: 'modified' }],
  });

  const result = await main({
    github,
    context: workflowRunContext({ prs: [{ number: 21, head: { sha: 'head-sha' } }] }),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'skipped');
  assert.equal(result.reason, 'head-changed');
  assert.ok(!callNames(calls).includes('merge'));
  assert.ok(!callNames(calls).includes('createReview'));
});

test('main：workflow_run 来源不是 pull_request 时跳过', async () => {
  const { github, calls } = createFakeGithub();

  const result = await main({
    github,
    context: workflowRunContext({ event: 'push' }),
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'skipped');
  assert.equal(result.reason, 'not-a-pull-request-run');
  assert.deepEqual(calls, []);
});

test('main：目标分支不是 main 时跳过', async () => {
  const { github, calls } = createFakeGithub({ files: [] });
  const context = createContext();
  context.payload.pull_request.base.ref = 'develop';

  const result = await main({
    github,
    context,
    core: createCore(),
    options: { enabled: true, autoMerge: true, allowedFields: ['version', 'description'] },
  });

  assert.equal(result.action, 'skipped');
  assert.equal(result.reason, 'base-branch');
  assert.deepEqual(calls, []);
});
