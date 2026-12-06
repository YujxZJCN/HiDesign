import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  cancelAgentRun,
  listWorkspaceAgentRuns,
  resetAgentRunManagerForTests,
  startAgentRun,
  subscribeToAgentRun,
} from '../packages/agent-core/src/index';
import type { AgentRunRequest, AgentRunResponse, AgentStreamEvent, ProjectRecord } from '../packages/shared/src/index';

function makeProject(id = 'proj-resume-1', workspaceId = 'ws-alpha'): ProjectRecord {
  return {
    id,
    workspaceId,
    name: '测试恢复项目',
    slug: 'resume-test',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'resume-test-live',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '测试刷新恢复进行中的 AI 生成任务',
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [],
    },
    files: { 'index.html': '<!doctype html><html><body><h1>Initial</h1></body></html>' },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: '2026-11-25T12:00:00.000Z',
  };
}

function makeRequest(projectId = 'proj-resume-1', prompt = '帮我把顶部栏改成深色'): AgentRunRequest {
  return {
    projectId,
    stage: 'prototype',
    prompt,
    displayContent: prompt,
  };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('Resumable agent run survives browser refresh (unsubscribe), restores live progress, and saves cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-runmgr-'));
  resetAgentRunManagerForTests('boot-1');

  try {
    const project = makeProject('proj-r1', 'ws-alpha');
    const gateMid = deferred<void>();
    const gateFinish = deferred<void>();
    let persistedCount = 0;
    let completedHookCount = 0;

    const { run, alreadyRunning } = startAgentRun({
      project,
      request: makeRequest('proj-r1', '重做首页布局并加上筛选条'),
      workspaceId: 'ws-alpha',
      journalDataRoot: tmpDir,
      executeRun: async (proj, req, emit, signal) => {
        emit({ type: 'thinking_delta', delta: '分析当前页面结构...' });
        emit({
          type: 'tool_start',
          step: { id: 'step-1', name: 'write_html', label: '写入 index.html', status: 'running' },
        });
        await gateMid.promise;
        assert.equal(signal?.aborted, false, 'Browser refresh must NEVER abort server run');

        const updatedProj: ProjectRecord = {
          ...proj,
          files: { 'index.html': '<!doctype html><html><body><h1>Updated Live</h1></body></html>' },
        };
        emit({
          type: 'tool_done',
          step: { id: 'step-1', name: 'write_html', label: '写入 index.html', status: 'done', durationMs: 42 },
        });
        emit({ type: 'project_update', project: updatedProj });
        emit({ type: 'text_delta', delta: '已完成首页布局重构。' });

        await gateFinish.promise;
        emit({ type: 'text_delta', delta: '筛选条已联动生效。' });

        const finalProject: ProjectRecord = {
          ...updatedProj,
          messages: [
            { id: 'u1', role: 'user', stage: 'prototype', content: req.prompt, createdAt: '2026-11-25T12:00:01Z' },
            { id: 'a1', role: 'assistant', stage: 'prototype', content: '已完成首页布局重构。筛选条已联动生效。', createdAt: '2026-11-25T12:00:02Z' },
          ],
        };
        const resp: AgentRunResponse = {
          project: finalProject,
          reply: '已完成首页布局重构。筛选条已联动生效。',
          thinking: '分析当前页面结构...',
          toolSteps: [{ id: 'step-1', name: 'write_html', label: '写入 index.html', status: 'done', durationMs: 42 }],
          agentBadge: 'Cloud Agent (test)',
          actionsTaken: ['写入 index.html'],
          modelUsed: 'test-model',
          mode: 'live-llm',
        };
        return resp;
      },
      persistProject: async (_before, res) => {
        persistedCount += 1;
        return res.project;
      },
      onCompleted: () => {
        completedHookCount += 1;
      },
    });

    assert.equal(alreadyRunning, false);
    assert.equal(run.status, 'running');

    // Original tab subscribes, receives initial events, then simulates browser refresh (unsubscribe)
    const tab1Events: AgentStreamEvent[] = [];
    const sub1 = subscribeToAgentRun(run.runId, 'ws-alpha', (ev) => tab1Events.push(ev));
    assert.ok(sub1);
    await new Promise((r) => setTimeout(r, 10));
    sub1.unsubscribe();

    // Advance run while 0 subscribers are connected (mid-refresh window!)
    gateMid.resolve();
    await new Promise((r) => setTimeout(r, 20));

    // Refreshed tab queries active runs and verifies workspace isolation
    const alphaRuns = await listWorkspaceAgentRuns('ws-alpha', { journalDataRoot: tmpDir });
    assert.equal(alphaRuns.length, 1);
    assert.equal(alphaRuns[0].runId, run.runId);
    assert.equal(alphaRuns[0].pendingUser.prompt, '重做首页布局并加上筛选条');
    assert.equal(alphaRuns[0].thinking, '分析当前页面结构...');
    assert.equal(alphaRuns[0].text, '已完成首页布局重构。');
    assert.equal(alphaRuns[0].toolSteps.length, 1);
    assert.equal(alphaRuns[0].toolSteps[0].status, 'done');

    const otherRuns = await listWorkspaceAgentRuns('ws-other', { journalDataRoot: tmpDir });
    assert.equal(otherRuns.length, 0);
    assert.equal(subscribeToAgentRun(run.runId, 'ws-other', () => {}), null);

    // Duplicate start on same project is rejected cleanly with alreadyRunning=true
    const dup = startAgentRun({
      project,
      request: makeRequest('proj-r1', '重复提交'),
      workspaceId: 'ws-alpha',
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
    });
    assert.equal(dup.alreadyRunning, true);
    assert.equal(dup.run.runId, run.runId);

    // Refreshed tab re-attaches and receives full snapshot + remaining live events + final done
    const tab2Events: AgentStreamEvent[] = [];
    const sub2 = subscribeToAgentRun(run.runId, 'ws-alpha', (ev) => tab2Events.push(ev));
    assert.ok(sub2);
    assert.equal(sub2.snapshot.latestProject?.files['index.html'], '<!doctype html><html><body><h1>Updated Live</h1></body></html>');

    gateFinish.resolve();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(persistedCount, 1);
    assert.equal(completedHookCount, 1);
    assert.ok(tab2Events.some((e) => e.type === 'text_delta' && e.delta === '筛选条已联动生效。'));
    const doneEv = tab2Events.find((e) => e.type === 'done');
    assert.ok(doneEv && doneEv.type === 'done');
    assert.equal(doneEv.response.project.messages.length, 2);

    // Active runs list is now empty after clean completion
    const afterDone = await listWorkspaceAgentRuns('ws-alpha', { journalDataRoot: tmpDir });
    assert.equal(afterDone.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Explicit user Stop cancels server AbortSignal while background errors and server restarts surface retryable turns', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-runmgr-err-'));
  resetAgentRunManagerForTests('boot-A');

  try {
    // 1. Explicit Stop aborts server run
    const project = makeProject('proj-stop', 'ws-alpha');
    let serverSignalAborted = false;
    const { run: stopRun } = startAgentRun({
      project,
      request: makeRequest('proj-stop', '生成一个很长的页面'),
      workspaceId: 'ws-alpha',
      journalDataRoot: tmpDir,
      executeRun: async (_p, _r, _emit, signal) => {
        await new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => {
            serverSignalAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
        throw new Error('unreachable');
      },
      persistProject: async (_b, r) => r.project,
    });

    const stopEvents: AgentStreamEvent[] = [];
    subscribeToAgentRun(stopRun.runId, 'ws-alpha', (ev) => stopEvents.push(ev));
    await new Promise((r) => setTimeout(r, 10));

    // Wrong workspace cannot cancel
    const forbidden = await cancelAgentRun(stopRun.runId, 'ws-other', { journalDataRoot: tmpDir });
    assert.equal(forbidden.ok, false);
    assert.equal(serverSignalAborted, false);

    // Right workspace cancels cleanly
    const stopped = await cancelAgentRun(stopRun.runId, 'ws-alpha', { journalDataRoot: tmpDir });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status, 'aborted');
    assert.equal(serverSignalAborted, true);
    assert.ok(stopEvents.some((e) => e.type === 'aborted'));

    // 2. Background error while 0 subscribers connected is retained once for reload recovery
    const errGate = deferred<void>();
    const { run: errRun } = startAgentRun({
      project: makeProject('proj-err', 'ws-alpha'),
      request: makeRequest('proj-err', '帮我优化配色'),
      workspaceId: 'ws-alpha',
      journalDataRoot: tmpDir,
      executeRun: async () => {
        await errGate.promise;
        throw new Error('Upstream 502｜请稍后重试');
      },
      persistProject: async (_b, r) => r.project,
    });
    errGate.resolve();
    await new Promise((r) => setTimeout(r, 25));

    const recoveredErrors = await listWorkspaceAgentRuns('ws-alpha', { journalDataRoot: tmpDir });
    assert.equal(recoveredErrors.length, 1);
    assert.equal(recoveredErrors[0].runId, errRun.runId);
    assert.equal(recoveredErrors[0].status, 'error');
    assert.equal(recoveredErrors[0].pendingUser.prompt, '帮我优化配色');
    assert.match(recoveredErrors[0].error || '', /Upstream 502/);

    // Dismissing acknowledged error removes it so future reloads don't duplicate
    await cancelAgentRun(errRun.runId, 'ws-alpha', { journalDataRoot: tmpDir });
    assert.equal((await listWorkspaceAgentRuns('ws-alpha', { journalDataRoot: tmpDir })).length, 0);

    // 3. Server process restart recovers in-flight disk journal entry as retryable 'interrupted' run
    const hangGate = deferred<void>();
    const { run: orphanRun } = startAgentRun({
      project: makeProject('proj-orphan', 'ws-alpha'),
      request: makeRequest('proj-orphan', '服务端重启前发的请求'),
      workspaceId: 'ws-alpha',
      journalDataRoot: tmpDir,
      executeRun: async () => {
        await hangGate.promise;
        throw new Error('never');
      },
      persistProject: async (_b, r) => r.project,
    });
    await new Promise((r) => setTimeout(r, 30));

    // Simulate process restart with a fresh bootId
    resetAgentRunManagerForTests('boot-B');
    const interrupted = await listWorkspaceAgentRuns('ws-alpha', { journalDataRoot: tmpDir });
    assert.equal(interrupted.length, 1);
    assert.equal(interrupted[0].runId, orphanRun.runId);
    assert.equal(interrupted[0].status, 'interrupted');
    assert.equal(interrupted[0].pendingUser.prompt, '服务端重启前发的请求');

    await cancelAgentRun(orphanRun.runId, 'ws-alpha', { journalDataRoot: tmpDir });
    assert.equal((await listWorkspaceAgentRuns('ws-alpha', { journalDataRoot: tmpDir })).length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
