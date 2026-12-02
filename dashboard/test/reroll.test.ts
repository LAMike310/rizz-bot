import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import test from 'node:test';
import {POST as rerollDraft} from '../app/api/drafts/[draftId]/reroll/route';
import {DraftPanel} from '../components/draft-panel';
import {issueSession, rerollControlMode} from '../lib/owner-auth';

const SECRET = 'owner-secret-value';
const SESSION = 'session-secret-val';
const TOKEN = 'agent-token-value1';

function draft(sendable: boolean) {
  return {
    kind: 'draft' as const,
    id: '86',
    timestamp: '2026-11-16T18:00:00.000Z',
    timeLabel: '1:00 PM',
    status: sendable ? 'active' : 'stale',
    statusLabel: sendable ? 'Ready' : 'Stale',
    sendable,
    options: [{style: 'natural', label: 'Friday drink', replyEs: 'El viernes?', translationEn: 'Friday?'}],
    selectedOption: null,
    relatedMessageId: null,
    previousDraftId: null,
    approvedAt: null,
    sentAt: null,
    expiresAt: null,
    hasSendId: false,
    warning: null
  };
}

test('reroll stays off until the shared flag is enabled', () => {
  const previous = process.env.DRAFT_REROLL_ENABLED;
  delete process.env.DRAFT_REROLL_ENABLED;
  assert.equal(rerollControlMode('anything'), 'off');
  process.env.DRAFT_REROLL_ENABLED = 'true';
  process.env.DASHBOARD_OWNER_SECRET = SECRET;
  process.env.DASHBOARD_SESSION_SECRET = SESSION;
  process.env.DASHBOARD_AGENT_TOKEN = TOKEN;
  try {
    assert.equal(rerollControlMode(undefined), 'locked');
    assert.equal(rerollControlMode(issueSession()), 'ready');
  } finally {
    if (previous == null) delete process.env.DRAFT_REROLL_ENABLED;
    else process.env.DRAFT_REROLL_ENABLED = previous;
  }
});

test('the reroll route rejects a disabled flag before it reaches the agent', async () => {
  const previous = process.env.DRAFT_REROLL_ENABLED;
  delete process.env.DRAFT_REROLL_ENABLED;
  try {
    const response = await rerollDraft(new Request('http://127.0.0.1/api/drafts/86/reroll', {
      method: 'POST',
      headers: {'idempotency-key': 'dashboard-key', 'x-inbox-request': '1', origin: 'http://127.0.0.1'},
      body: '{}'
    }), {params: Promise.resolve({draftId: '86'})});
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'REROLL_DISABLED');
  } finally {
    if (previous == null) delete process.env.DRAFT_REROLL_ENABLED;
    else process.env.DRAFT_REROLL_ENABLED = previous;
  }
});

test('the refresh control is only on the current sendable draft', () => {
  const ready = renderToStaticMarkup(createElement(DraftPanel, {
    draft: draft(true),
    open: true,
    latest: true,
    onToggle() {},
    rerollControls: 'ready'
  }));
  assert.match(ready, /Generate three new replies/);
  const old = renderToStaticMarkup(createElement(DraftPanel, {
    draft: draft(false),
    open: true,
    latest: false,
    onToggle() {},
    rerollControls: 'ready'
  }));
  assert.equal(old.includes('Generate three new replies'), false);
  const hidden = renderToStaticMarkup(createElement(DraftPanel, {
    draft: draft(true),
    open: true,
    latest: true,
    onToggle() {},
    rerollControls: 'off'
  }));
  assert.equal(hidden.includes('Generate three new replies'), false);
});
