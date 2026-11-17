'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {Store} = require('../src/db');
const {DatingAgent} = require('../src/agent');
const {DraftDelivery} = require('../src/drafts');
const {startApprovalBridge} = require('../src/approval-bridge');
const {dbFixture, agentConfig, quietLogger, incoming, suggested} = require('./helpers');

function harness({sendEnabled = true, ready = true} = {}) {
  const f = dbFixture();
  const sent = [];
  let contactCalls = 0;
  let release = () => {};
  let hold = false;
  const owner = '573009999999@c.us';
  const client = {
    info: {wid: {_serialized: owner}},
    sendMessage: async (id, text) => {
      if (id === f.chat) {
        contactCalls += 1;
        if (hold) await new Promise((resolve) => { release = resolve; });
      }
      sent.push({id, text});
      return {id: {_serialized: `out-${sent.length}`}};
    }
  };
  const drafts = new DraftDelivery({
    client, testChatId: f.chat, label: 'Wrong global label', logger: quietLogger(),
    draftOnly: !sendEnabled, approvedSendEnabled: sendEnabled,
    isApprovedRecipient: (chatId) => f.db.canSendTo(chatId)
  });
  const agent = new DatingAgent({
    db: f.db, drafts, config: {...agentConfig(), draftTtlMinutes: 120}, logger: quietLogger(),
    ai: {generate: async () => { throw new Error('generation must not run during send'); }},
    setTimer() { return 1; }, clearTimer() {}
  });
  f.db.saveEvent({...incoming(f.chat, 'm1', 'Jajaja sí, el viernes estoy libre.'), direction: 'incoming'});
  const draft = f.db.saveDraft({
    chatId: f.chat, revision: 1, options: suggested.options, model: 'mock',
    expiresAt: new Date(Date.now() + 60 * 60000).toISOString()
  });
  assert.equal(f.db.activateDraft(draft.id, 'note-1', draft.expires_at), true);
  return {
    f, sent, owner, agent, draft, drafts,
    hold(next) { hold = next; },
    release() { release(); },
    contactCalls: () => contactCalls
  };
}

function contactSends(x) {
  return x.sent.filter((item) => item.id === x.f.chat);
}

test('dashboard send uses the stored recipient and exact Spanish text', async () => {
  const x = harness();
  try {
    const result = await x.agent.approveAndSendDraft({
      source: 'dashboard', draftId: x.draft.id, option: 2, approvalEventId: 'dash:tab-one-1',
      chatId: '19995550000@c.us', phone: '19995550000', text: 'rewritten'
    });
    assert.equal(result.ok, true);
    assert.equal(contactSends(x).length, 1);
    assert.equal(contactSends(x)[0].id, x.f.chat);
    assert.equal(contactSends(x)[0].text, suggested.options[1].reply_es);
    const attempt = x.f.db.attemptByEvent('dash:tab-one-1');
    assert.equal(attempt.source, 'dashboard');
    assert.equal(attempt.recipient_chat_id, x.f.chat);
    assert.equal(attempt.status, 'sent');
    assert.equal(attempt.option, 2);
  } finally { x.agent.stop(); x.f.close(); }
});

test('expired, superseded, sent, invalid, and missing drafts do not send', async () => {
  const expired = harness();
  try {
    expired.f.db.db.prepare(`UPDATE drafts SET expires_at=? WHERE id=?`).run('2000-01-01T00:00:00.000Z', expired.draft.id);
    const result = await expired.agent.approveAndSendDraft({
      source: 'dashboard', draftId: expired.draft.id, option: 1, approvalEventId: 'dash:expired01'
    });
    assert.equal(result.code, 'expired');
    assert.equal(contactSends(expired).length, 0);
  } finally { expired.agent.stop(); expired.f.close(); }

  const stale = harness();
  try {
    stale.agent.onIncoming(incoming(stale.f.chat, 'm2', 'Espera'));
    const result = await stale.agent.approveAndSendDraft({
      source: 'dashboard', draftId: stale.draft.id, option: 1, approvalEventId: 'dash:stale0001'
    });
    assert.equal(result.code, 'stale');
    assert.equal(contactSends(stale).length, 0);
  } finally { stale.agent.stop(); stale.f.close(); }

  const used = harness();
  try {
    await used.agent.handleApproval({approvalWhatsappId: 'ap-used', quotedWhatsappId: 'note-1', option: 3});
    const again = await used.agent.approveAndSendDraft({
      source: 'dashboard', draftId: used.draft.id, option: 1, approvalEventId: 'dash:already01'
    });
    assert.equal(again.ok, false);
    assert.equal(contactSends(used).length, 1);
    assert.equal(contactSends(used)[0].text, suggested.options[2].reply_es);
  } finally { used.agent.stop(); used.f.close(); }

  const bad = harness();
  try {
    const option = await bad.agent.approveAndSendDraft({
      source: 'dashboard', draftId: bad.draft.id, option: 4, approvalEventId: 'dash:badoption'
    });
    const missing = await bad.agent.approveAndSendDraft({
      source: 'dashboard', draftId: 999999, option: 1, approvalEventId: 'dash:missing01'
    });
    assert.equal(option.code, 'invalid-option');
    assert.equal(missing.code, 'unknown-notification');
    assert.equal(contactSends(bad).length, 0);
    assert.equal(bad.f.db.draft(bad.draft.id).status, 'active');
  } finally { bad.agent.stop(); bad.f.close(); }
});

test('disabled contacts and ambiguous identities never receive a dashboard send', async () => {
  const paused = harness();
  try {
    paused.f.db.db.prepare('UPDATE contacts SET enabled=0 WHERE chat_id=?').run(paused.f.chat);
    const result = await paused.agent.approveAndSendDraft({
      source: 'dashboard', draftId: paused.draft.id, option: 1, approvalEventId: 'dash:paused001'
    });
    assert.equal(result.code, 'paused');
    assert.equal(contactSends(paused).length, 0);
  } finally { paused.agent.stop(); paused.f.close(); }

  const unmapped = harness();
  try {
    unmapped.f.db.db.prepare('DELETE FROM contact_aliases WHERE alias=?').run(unmapped.f.chat);
    const result = await unmapped.agent.approveAndSendDraft({
      source: 'dashboard', draftId: unmapped.draft.id, option: 1, approvalEventId: 'dash:nomap0001'
    });
    assert.equal(result.code, 'identity-mismatch');
    assert.equal(contactSends(unmapped).length, 0);
    assert.equal(unmapped.f.db.draft(unmapped.draft.id).status, 'active');
  } finally { unmapped.agent.stop(); unmapped.f.close(); }

  const collided = harness();
  try {
    collided.f.db.db.prepare(`INSERT INTO contacts(chat_id, phone, enabled, display_name) VALUES(?,?,1,?)`)
      .run('999@lid', '15551234567', 'Other');
    const result = await collided.agent.approveAndSendDraft({
      source: 'dashboard', draftId: collided.draft.id, option: 1, approvalEventId: 'dash:collide01'
    });
    assert.equal(result.code, 'identity-mismatch');
    assert.equal(contactSends(collided).length, 0);
  } finally { collided.agent.stop(); collided.f.close(); }

  const lid = harness();
  try {
    lid.f.db.db.prepare(`INSERT INTO contacts(chat_id, phone, enabled, display_name) VALUES(?,?,0,?)`)
      .run('999@lid', '15550000099', 'Other');
    lid.f.db.db.prepare('UPDATE contact_aliases SET chat_id=? WHERE alias=?').run('999@lid', lid.f.chat);
    const result = await lid.agent.approveAndSendDraft({
      source: 'whatsapp', option: 1, approvalEventId: 'ap-lid', notificationWhatsappId: 'note-1'
    });
    assert.equal(result.code, 'identity-mismatch');
    assert.equal(contactSends(lid).length, 0);
  } finally { lid.agent.stop(); lid.f.close(); }
});

test('concurrent approvals and repeated idempotency keys send once', async () => {
  const raced = harness();
  raced.hold(true);
  try {
    const first = raced.agent.approveAndSendDraft({
      source: 'dashboard', draftId: raced.draft.id, option: 1, approvalEventId: 'dash:tab-aaa-1'
    });
    const second = raced.agent.approveAndSendDraft({
      source: 'dashboard', draftId: raced.draft.id, option: 2, approvalEventId: 'dash:tab-bbb-2'
    });
    const third = raced.agent.handleApproval({approvalWhatsappId: 'ap-race', quotedWhatsappId: 'note-1', option: 3});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(raced.contactCalls(), 1);
    raced.release();
    const results = await Promise.all([first, second, third]);
    assert.equal(results.filter((item) => item.ok).length, 1);
    assert.equal(contactSends(raced).length, 1);
  } finally { raced.agent.stop(); raced.f.close(); }

  const same = harness();
  try {
    const seen = new Set();
    const live = same.agent.handleApproval({approvalWhatsappId: 'ap-live', quotedWhatsappId: 'note-1', option: 1});
    const polled = same.agent.handleApproval({approvalWhatsappId: 'ap-live', quotedWhatsappId: 'note-1', option: 1});
    const pair = await Promise.all([live, polled]);
    assert.equal(pair.filter((item) => item.ok).length, 1);
    assert.equal(pair.some((item) => item.code === 'duplicate-approval'), true);
    assert.equal(contactSends(same).length, 1);
    const replay = await same.agent.approveAndSendDraft({
      source: 'dashboard', draftId: same.draft.id, option: 1, approvalEventId: 'dash:replay001'
    });
    assert.equal(replay.ok, false);
    assert.equal(contactSends(same).length, 1);
    for (const item of contactSends(same)) seen.add(item.text);
    assert.equal(seen.size, 1);
    const replayLive = await same.agent.handleApproval({approvalWhatsappId: 'ap-live', quotedWhatsappId: 'note-1', option: 1});
    assert.equal(replayLive.code, 'duplicate-approval');
    const again = await same.agent.approveAndSendDraft({
      source: 'dashboard', draftId: same.draft.id, option: 2, approvalEventId: 'dash:replay001'
    });
    assert.equal(again.code, 'sent');
    assert.equal(contactSends(same).length, 1);
    same.f.db.enableContact('15550000002@c.us', '15550000002', 'Other', ['15550000002@c.us']);
    same.f.db.saveEvent({...incoming('15550000002@c.us', 'm-other', 'Hola'), direction: 'incoming'});
    const other = same.f.db.saveDraft({
      chatId: '15550000002@c.us', revision: 1, options: suggested.options, model: 'mock',
      expiresAt: new Date(Date.now() + 60000).toISOString()
    });
    assert.equal(same.f.db.activateDraft(other.id, 'note-other', other.expires_at), true);
    const borrowed = await same.agent.approveAndSendDraft({
      source: 'dashboard', draftId: other.id, option: 2, approvalEventId: 'ap-live'
    });
    assert.equal(borrowed.code, 'idempotency-conflict');
    assert.equal(same.f.db.draft(other.id).status, 'active');
    assert.equal(same.sent.filter((item) => item.id === '15550000002@c.us').length, 0);
  } finally { same.agent.stop(); same.f.close(); }
});

test('uncertain sends are not retried after a claim or a lost database confirmation', async () => {
  const offline = harness();
  try {
    const result = await offline.agent.handleApproval({
      approvalWhatsappId: 'ap-offline', quotedWhatsappId: 'note-1', option: 2, ready: false
    });
    assert.equal(result.code, 'whatsapp-unavailable');
    assert.equal(contactSends(offline).length, 0);
    assert.equal(offline.f.db.draft(offline.draft.id).status, 'active');
  } finally { offline.agent.stop(); offline.f.close(); }

  const claimed = harness();
  try {
    const now = new Date().toISOString();
    const hold = claimed.f.db.claimApproval({
      notificationWhatsappId: 'note-1', approvalWhatsappId: 'ap-crash', option: 1, now
    });
    assert.equal(hold.ok, true);
    claimed.f.db.close();
    const reopened = new Store(claimed.f.filename, {driver: 'builtin'});
    try {
      assert.equal(reopened.draft(claimed.draft.id).status, 'uncertain');
      assert.equal(reopened.attemptByEvent('ap-crash').status, 'uncertain');
      const drafts = new DraftDelivery({
        client: {
          info: {wid: {_serialized: claimed.owner}},
          sendMessage: async (id, text) => {
            claimed.sent.push({id, text});
            return {id: {_serialized: 'should-not-send'}};
          }
        },
        logger: quietLogger(), draftOnly: false, approvedSendEnabled: true,
        isApprovedRecipient: (chatId) => reopened.canSendTo(chatId)
      });
      const agent = new DatingAgent({
        db: reopened, drafts, config: agentConfig(), logger: quietLogger(),
        ai: {generate: async () => suggested}, setTimer() { return 1; }, clearTimer() {}
      });
      const retry = await agent.handleApproval({approvalWhatsappId: 'ap-retry', quotedWhatsappId: 'note-1', option: 1});
      assert.equal(retry.ok, false);
      assert.equal(contactSends(claimed).length, 0);
      agent.stop();
    } finally { reopened.close(); }
  } finally { fs.rmSync(claimed.f.dir, {recursive: true, force: true}); }

  const lost = harness();
  try {
    lost.f.db.markSent = () => { throw new Error('disk full'); };
    const result = await lost.agent.handleApproval({approvalWhatsappId: 'ap-disk', quotedWhatsappId: 'note-1', option: 1});
    assert.equal(result.code, 'uncertain');
    assert.equal(contactSends(lost).length, 1);
    assert.equal(lost.f.db.draft(lost.draft.id).status, 'uncertain');
    const retry = await lost.agent.handleApproval({approvalWhatsappId: 'ap-disk-2', quotedWhatsappId: 'note-1', option: 1});
    assert.equal(retry.ok, false);
    assert.equal(contactSends(lost).length, 1);
  } finally { lost.agent.stop(); lost.f.close(); }
});

test('an outgoing echo with the same WhatsApp id is stored once', () => {
  const x = harness();
  try {
    x.agent.onOutgoing(incoming(x.f.chat, 'out-1', suggested.options[0].reply_es));
    x.agent.onOutgoing(incoming(x.f.chat, 'out-1', suggested.options[0].reply_es));
    assert.equal(x.f.db.countMessages(x.f.chat), 2);
    const rows = x.f.db.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE whatsapp_id=?`).get('out-1');
    assert.equal(rows.n, 1);
  } finally { x.agent.stop(); x.f.close(); }
});

test('the loopback bridge ignores browser recipient fields and deduplicates', async () => {
  const x = harness();
  const token = 'bridge-token-value';
  const bridge = startApprovalBridge({
    token, port: 0, log: quietLogger(),
    approve: (input) => x.agent.approveAndSendDraft({...input, source: 'dashboard', ready: true})
  });
  try {
    await new Promise((resolve) => bridge.once('listening', resolve));
    const address = bridge.address();
    assert.equal(address.address, '127.0.0.1');
    const endpoint = `http://127.0.0.1:${address.port}/internal/drafts/${x.draft.id}/send`;
    const denied = await fetch(endpoint, {method: 'POST', headers: {'idempotency-key': 'browser-01'}});
    assert.equal(denied.status, 401);
    const sent = await fetch(endpoint, {
      method: 'POST',
      headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': 'browser-01'},
      body: JSON.stringify({option: 2, chat_id: '1999@lid', phone: '19995550000', text: 'nope'})
    });
    assert.equal(sent.status, 200);
    const body = await sent.json();
    assert.equal(body.code, 'SENT');
    assert.equal(contactSends(x).length, 1);
    assert.equal(contactSends(x)[0].id, x.f.chat);
    assert.equal(contactSends(x)[0].text, suggested.options[1].reply_es);
    const replay = await fetch(endpoint, {
      method: 'POST',
      headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': 'browser-01'},
      body: JSON.stringify({option: 1, chat_id: '1999@lid'})
    });
    assert.equal(replay.status, 200);
    assert.equal(contactSends(x).length, 1);
  } finally {
    await new Promise((resolve) => bridge.close(() => resolve()));
    x.agent.stop();
    x.f.close();
  }
});
