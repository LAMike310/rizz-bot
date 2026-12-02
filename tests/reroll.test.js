'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {DatingAgent} = require('../src/agent');
const {DraftDelivery, formatDraft} = require('../src/drafts');
const {Store} = require('../src/db');
const {OpenRouter} = require('../src/openrouter');
const {publicOutcome} = require('../src/approval');
const {
  parseOwnerApproval, parseOwnerDraftCommand, handleOwnerDraftCommand, parseOwnerCommand, isFreshEvent, exactDraftChoice
} = require('../src/whatsapp');
const {Clock, dbFixture, agentConfig, quietLogger, incoming, deferred, suggested} = require('./helpers');

const fresh = {
  should_reply: true,
  model: 'mock-reroll',
  usage: {total_tokens: 4},
  options: [
    {style: 'natural', reply_es: 'Quieres caminar mañana?', translation_en: 'Want to walk tomorrow?'},
    {style: 'playful', reply_es: 'Te debo un café y una historia.', translation_en: 'I owe you a coffee and a story.'},
    {style: 'direct', reply_es: 'El sábado en la tarde te queda?', translation_en: 'Does Saturday afternoon work?'}
  ]
};

function ownerMessage(body, extra = {}) {
  const owner = '573009999999@c.us';
  const now = Date.now();
  return {
    body,
    fromMe: true,
    from: owner,
    to: owner,
    timestamp: extra.timestamp ?? Math.floor(now / 1000),
    id: {_serialized: extra.id || 'cmd-1', remote: owner, fromMe: true},
    quotedMessageId: extra.quoted,
    owner,
    now
  };
}

function harness({reroll = true, sendEnabled = true, aiGenerate = async () => fresh, deliver} = {}) {
  const f = dbFixture();
  const clock = new Clock();
  const calls = [];
  const notices = [];
  const owner = '573009999999@c.us';
  const sent = [];
  const client = {
    info: {wid: {_serialized: owner}},
    sendMessage: async (id, text) => {
      sent.push({id, text});
      return {id: {_serialized: `out-${sent.length}`}};
    }
  };
  const drafts = new DraftDelivery({
    client, testChatId: f.chat, logger: quietLogger(),
    draftOnly: !sendEnabled, approvedSendEnabled: sendEnabled,
    isApprovedRecipient: (chatId) => f.db.canSendTo(chatId)
  });
  if (deliver) drafts.deliver = deliver;
  const realNotify = drafts.notifyOwner.bind(drafts);
  drafts.notifyOwner = async (text) => {
    notices.push(text);
    return realNotify(text);
  };
  const agent = new DatingAgent({
    db: f.db,
    drafts,
    config: {
      ...agentConfig(),
      draftTtlMinutes: 120,
      draftRerollEnabled: reroll,
      draftRerollCooldownMs: 5000,
      draftRerollHourlyLimit: 10,
      maxHistory: 30
    },
    logger: quietLogger(),
    ai: {generate: async (args) => { calls.push(args); return aiGenerate(args, calls.length); }},
    setTimer: clock.setTimeout,
    clearTimer: clock.clearTimeout,
    now: () => Date.now()
  });
  f.db.saveEvent({...incoming(f.chat, 'm1', 'Hola, el viernes estás libre?'), direction: 'incoming'});
  const draft = f.db.saveDraft({
    chatId: f.chat, revision: 1, options: suggested.options, model: 'mock',
    expiresAt: new Date(Date.now() + 60 * 60000).toISOString()
  });
  assert.equal(f.db.activateDraft(draft.id, 'note-86', draft.expires_at), true);
  return {f, clock, agent, calls, notices, sent, owner, draft: f.db.draft(draft.id)};
}

test('quoted 0 is a reroll command and is not dropped as a falsy choice', async () => {
  const owner = '573009999999@c.us';
  const base = ownerMessage('0', {quoted: 'note-86', id: 'cmd-0'});
  assert.equal(exactDraftChoice('0'), '0');
  assert.equal(await parseOwnerApproval(base, owner), null);
  const parsed = await parseOwnerDraftCommand(base, owner);
  assert.deepEqual(parsed.action, 'reroll');
  assert.equal(parsed.quotedWhatsappId, 'note-86');
  assert.equal(parsed.commandWhatsappId, 'cmd-0');
  for (const option of ['1', '2', '3']) {
    const send = await parseOwnerDraftCommand(ownerMessage(option, {quoted: 'note-86', id: `cmd-${option}`}), owner);
    assert.equal(send.action, 'send');
    assert.equal(send.option, Number(option));
  }
  assert.equal(await parseOwnerDraftCommand(ownerMessage('0', {id: 'bare'}), owner), null);
  assert.equal(await parseOwnerDraftCommand(ownerMessage('00', {quoted: 'note-86'}), owner), null);
  assert.equal(await parseOwnerDraftCommand(ownerMessage('/0', {quoted: 'note-86'}), owner), null);
  assert.equal(await parseOwnerDraftCommand(ownerMessage('0 please', {quoted: 'note-86'}), owner), null);
  assert.equal(await parseOwnerDraftCommand({...ownerMessage('0', {quoted: 'note-86'}), fromMe: false, from: '15551234567@c.us'}, owner), null);
  assert.equal(parseOwnerCommand('/list').command, 'list');
  assert.equal(await parseOwnerDraftCommand(ownerMessage('/pause +15551234567'), owner), null);
  const old = ownerMessage('0', {quoted: 'note-86', timestamp: 1});
  let calls = 0;
  const handled = await handleOwnerDraftCommand(old, {
    ownerId: owner, blocked: '', maxEventAgeMs: 30000, readyAt: Date.now(), now: Date.now(),
    handlers: {onReroll() { calls += 1; }}, log: quietLogger()
  });
  assert.equal(handled, false);
  assert.equal(calls, 0);
  assert.equal(isFreshEvent(old, 30000, Date.now(), Date.now()), false);
});

test('a quoted 0 creates one replacement and leaves the source options intact', async () => {
  const x = harness();
  try {
    const before = x.f.db.draft(x.draft.id).options_json;
    const result = await x.agent.handleReroll({quotedWhatsappId: 'note-86', commandWhatsappId: 'cmd-0'});
    assert.equal(result.outcome, 'COMPLETED');
    assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].history.some((message) => message.body === suggested.options[0].reply_es), false);
    assert.equal(x.calls[0].avoidOptions[0].reply_es, suggested.options[0].reply_es);
    const source = x.f.db.draft(x.draft.id);
    const replacement = x.f.db.draft(result.replacementDraftId);
    assert.equal(source.options_json, before);
    assert.equal(source.status, 'stale');
    assert.equal(replacement.source_draft_id, source.id);
    assert.equal(replacement.chat_id, x.f.chat);
    assert.equal(replacement.status, 'active');
    assert.notEqual(replacement.id, source.id);
    assert.equal(x.sent.filter((item) => item.id === x.f.chat).length, 0);
    assert.equal(x.notices.length, 0);
    const note = x.sent.find((item) => item.id === x.owner);
    assert.match(note.text, new RegExp(`Rerolled from #${source.id}`));
    assert.match(note.text, /1 \/ 2 \/ 3\* Send · \*0\* Reroll/);
    assert.equal(/Rerolling/.test(note.text), false);
    const again = await x.agent.handleReroll({quotedWhatsappId: 'note-86', commandWhatsappId: 'cmd-0'});
    assert.equal(again.duplicate, true);
    assert.equal(x.calls.length, 1);
    assert.equal(x.f.db.draftsFor(x.f.chat).length, 2);
    const sendOld = await x.agent.handleApproval({approvalWhatsappId: 'ap-old', quotedWhatsappId: 'note-86', option: 2});
    assert.equal(sendOld.ok, false);
    assert.equal(x.sent.filter((item) => item.id === x.f.chat).length, 0);
  } finally { x.agent.stop(); x.f.close(); }
});

test('the same command through both ingestion paths and a restart creates one draft', async () => {
  const x = harness();
  try {
    const command = {quotedWhatsappId: 'note-86', commandWhatsappId: 'cmd-live'};
    const [live, polled] = await Promise.all([
      x.agent.handleReroll(command),
      x.agent.handleReroll(command)
    ]);
    const outcomes = [live.outcome, polled.outcome].sort();
    assert.ok(outcomes.includes('COMPLETED'));
    assert.ok(outcomes.every((outcome) => outcome === 'COMPLETED' || outcome === 'GENERATING'));
    assert.equal(live.duplicate || polled.duplicate, true);
    assert.equal(x.calls.length, 1);
    x.f.db.close();
    const reopened = new Store(x.f.filename, {driver: 'builtin'});
    const agent = new DatingAgent({
      db: reopened, drafts: x.agent.drafts, config: x.agent.config, logger: quietLogger(),
      ai: {generate: async () => { throw new Error('replayed generation'); }},
      setTimer() { return 1; }, clearTimer() {}, now: () => Date.now()
    });
    try {
      const replay = await agent.handleReroll(command);
      assert.equal(replay.duplicate, true);
      assert.equal(reopened.draftsFor(x.f.chat).length, 2);
    } finally { agent.stop(); reopened.close(); }
  } finally { fs.rmSync(x.f.dir, {recursive: true, force: true}); }
});

test('send and reroll cannot claim the same draft', async () => {
  const won = harness();
  try {
    const sent = await won.agent.handleApproval({approvalWhatsappId: 'ap-send', quotedWhatsappId: 'note-86', option: 1});
    assert.equal(sent.ok, true);
    const blocked = await won.agent.rerollDraft({sourceDraftId: won.draft.id, source: 'dashboard', requestId: 'dash-late'});
    assert.equal(blocked.outcome, 'DRAFT_NOT_SENDABLE');
    assert.equal(won.calls.length, 0);
  } finally { won.agent.stop(); won.f.close(); }

  const held = harness();
  try {
    const gate = deferred();
    held.agent.ai.generate = async () => { await gate.promise; return fresh; };
    const pending = held.agent.rerollDraft({sourceDraftId: held.draft.id, source: 'whatsapp', requestId: 'cmd-hold'});
    await new Promise((resolve) => setTimeout(resolve, 20));
    const dashboard = await held.agent.handleApproval({approvalWhatsappId: 'dash:tab-send', quotedWhatsappId: '', option: 1, ready: true});
    // dashboard send goes through approveAndSendDraft via a direct claim
    const claimed = held.f.db.claimApproval({
      approvalWhatsappId: 'dash:tab-a', option: 1, now: new Date().toISOString(), source: 'dashboard', draftId: held.draft.id
    });
    assert.equal(claimed.code, 'reroll-reserved');
    assert.equal(publicOutcome(claimed).code, 'DRAFT_BUSY');
    const other = held.agent.rerollDraft({sourceDraftId: held.draft.id, source: 'dashboard', requestId: 'dash-other'});
    gate.resolve();
    const [first, second] = await Promise.all([pending, other]);
    assert.equal(first.outcome, 'COMPLETED');
    assert.equal(second.outcome, 'DRAFT_BUSY');
    assert.equal(held.f.db.draftsFor(held.f.chat).length, 2);
    assert.equal(dashboard.ok, false);
  } finally { held.agent.stop(); held.f.close(); }
});

test('incoming messages during reroll still produce one automatic draft', async () => {
  const x = harness();
  try {
    const gate = deferred();
    x.agent.ai.generate = async (args) => {
      x.calls.push(args);
      if (args.avoidOptions) await gate.promise;
      return args.avoidOptions ? fresh : suggested;
    };
    const pending = x.agent.rerollDraft({sourceDraftId: x.draft.id, source: 'whatsapp', requestId: 'cmd-race'});
    await new Promise((resolve) => setTimeout(resolve, 15));
    x.agent.onIncoming(incoming(x.f.chat, 'm2', 'Llegué'));
    x.agent.onIncoming(incoming(x.f.chat, 'm3', 'Sigues ahí?'));
    gate.resolve();
    const result = await pending;
    assert.equal(result.outcome, 'CONTEXT_CHANGED');
    assert.equal(x.f.db.draft(x.draft.id).status, 'stale');
    assert.equal(x.f.db.generationCue(x.f.chat).revision, x.f.db.revision(x.f.chat));
    x.clock.tick(45000);
    await x.agent.drain();
    const rows = x.f.db.draftsFor(x.f.chat);
    const automatic = rows.filter((row) => row.id !== x.draft.id && row.status === 'active');
    assert.equal(automatic.length, 1);
    assert.equal(x.calls.filter((args) => !args.avoidOptions).length, 1);
  } finally { x.agent.stop(); x.f.close(); }
});

test('an outgoing message invalidates reroll without starting automatic generation', async () => {
  const x = harness();
  try {
    const gate = deferred();
    x.agent.ai.generate = async (args) => { x.calls.push(args); await gate.promise; return fresh; };
    const pending = x.agent.rerollDraft({sourceDraftId: x.draft.id, source: 'dashboard', requestId: 'dash-out'});
    await new Promise((resolve) => setTimeout(resolve, 15));
    x.agent.onOutgoing(incoming(x.f.chat, 'out-1', 'Ya le escribí'));
    gate.resolve();
    const result = await pending;
    assert.equal(result.outcome, 'CONTEXT_CHANGED');
    x.clock.tick(45000);
    await x.agent.drain();
    assert.equal(x.f.db.draftsFor(x.f.chat).length, 1);
    assert.equal(x.f.db.generationCue(x.f.chat), null);
  } finally { x.agent.stop(); x.f.close(); }
});

test('no reply, invalid output, and repetition do not replace the source', async () => {
  const quiet = harness({aiGenerate: async () => ({should_reply: false, options: []})});
  try {
    const result = await quiet.agent.rerollDraft({sourceDraftId: quiet.draft.id, source: 'whatsapp', requestId: 'cmd-none'});
    assert.equal(result.outcome, 'NO_REPLY');
    assert.equal(quiet.f.db.draft(quiet.draft.id).status, 'active');
    assert.equal(quiet.f.db.draftsFor(quiet.f.chat).length, 1);
    assert.match(quiet.notices[0], /nothing to suggest/);
  } finally { quiet.agent.stop(); quiet.f.close(); }

  const broken = harness({aiGenerate: async () => { const error = new Error('timeout'); error.retryable = true; throw error; }});
  try {
    const result = await broken.agent.rerollDraft({sourceDraftId: broken.draft.id, source: 'dashboard', requestId: 'dash-timeout'});
    assert.equal(result.outcome, 'GENERATION_FAILED');
    assert.equal(broken.f.db.draft(broken.draft.id).status, 'active');
    assert.equal(broken.notices.length, 0);
  } finally { broken.agent.stop(); broken.f.close(); }
});

test('OpenRouter reroll reuses generation context and retries one repeated draft', async () => {
  const bodies = [];
  let attempt = 0;
  const ai = new OpenRouter({
    apiKey: 'TEST_SECRET', model: 'free/sample', logger: quietLogger(), sleep: async () => {},
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      bodies.push(body);
      attempt += 1;
      const options = attempt === 1 ? suggested.options : fresh.options;
      return {ok: true, json: async () => ({model: 'provider/actual', choices: [{message: {content: JSON.stringify({should_reply: true, options})}}]})};
    }
  });
  const result = await ai.generate({
    history: [{direction: 'incoming', body: 'Hola'}],
    prompt: 'Be concise',
    profile: {name: 'Mike'},
    avoidOptions: suggested.options
  });
  assert.equal(result.options[0].reply_es, fresh.options[0].reply_es);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].messages[1].content, 'Hola');
  assert.match(bodies[0].messages[0].content, /unsent owner-side drafts/i);
  assert.equal(bodies[0].messages.some((message) => message.role !== 'system' && String(message.content).includes(suggested.options[0].reply_es)), false);
  const stuck = new OpenRouter({
    apiKey: 'x', model: 'free/sample', logger: quietLogger(), sleep: async () => {},
    fetchImpl: async () => ({ok: true, json: async () => ({choices: [{message: {content: JSON.stringify({should_reply: true, options: suggested.options})}}]})})
  });
  await assert.rejects(
    () => stuck.generate({history: [{direction: 'incoming', body: 'Hola'}], prompt: 'p', profile: {}, avoidOptions: suggested.options}),
    (error) => error.invalidOutput && /repeated/.test(error.message)
  );
});

test('disabled reroll, rate limits, and abandoned reservations stay consistent', async () => {
  const off = harness({reroll: false});
  try {
    const result = await off.agent.handleReroll({quotedWhatsappId: 'note-86', commandWhatsappId: 'cmd-off'});
    assert.equal(result.outcome, 'REROLL_DISABLED');
    assert.equal(off.calls.length, 0);
    assert.equal(off.f.db.draft(off.draft.id).status, 'active');
    const repeat = await off.agent.handleReroll({quotedWhatsappId: 'note-86', commandWhatsappId: 'cmd-off'});
    assert.equal(repeat.duplicate, true);
    assert.equal(off.notices.length, 1);
  } finally { off.agent.stop(); off.f.close(); }

  const limited = harness();
  limited.agent.config = {...limited.agent.config, draftRerollCooldownMs: 0, draftRerollHourlyLimit: 1};
  try {
    const first = await limited.agent.rerollDraft({sourceDraftId: limited.draft.id, source: 'dashboard', requestId: 'dash-1'});
    assert.equal(first.outcome, 'COMPLETED');
    const second = await limited.agent.rerollDraft({sourceDraftId: first.replacementDraftId, source: 'dashboard', requestId: 'dash-2'});
    assert.equal(second.outcome, 'RATE_LIMITED');
    assert.equal(limited.calls.length, 1);
    const repeated = await limited.agent.rerollDraft({sourceDraftId: first.replacementDraftId, source: 'whatsapp', requestId: 'cmd-limit'});
    const replay = await limited.agent.rerollDraft({sourceDraftId: first.replacementDraftId, source: 'whatsapp', requestId: 'cmd-limit'});
    assert.equal(repeated.outcome, 'RATE_LIMITED');
    assert.equal(replay.duplicate, true);
    assert.equal(limited.notices.length, 1);
    assert.match(limited.notices[0], /cooling down/);
  } finally { limited.agent.stop(); limited.f.close(); }

  const crashed = harness();
  try {
    crashed.f.db.db.prepare(`INSERT INTO reroll_jobs(
      request_key, source, source_draft_id, chat_id, captured_revision, status, created_at, updated_at)
      VALUES('wa:abandoned','whatsapp',?,? ,1,'reserved',?,?)`).run(crashed.draft.id, crashed.f.chat, new Date().toISOString(), new Date().toISOString());
    crashed.f.db.noteGenerationCue(crashed.f.chat, 1);
    crashed.f.db.close();
    const reopened = new Store(crashed.f.filename, {driver: 'builtin'});
    try {
      assert.equal(reopened.rerollJobByKey('wa:abandoned').status, 'released');
      assert.equal(reopened.draft(crashed.draft.id).status, 'active');
      const drafts = new DraftDelivery({
        client: crashed.agent.drafts.client, testChatId: crashed.f.chat, logger: quietLogger(),
        draftOnly: false, approvedSendEnabled: true,
        isApprovedRecipient: (chatId) => reopened.canSendTo(chatId)
      });
      const agent = new DatingAgent({
        db: reopened, drafts, config: {...crashed.agent.config, draftRerollEnabled: true},
        logger: quietLogger(), ai: {generate: async () => suggested},
        setTimer() { return 1; }, clearTimer() {}, now: () => Date.now()
      });
      agent.recoverPendingGenerations();
      assert.equal(reopened.rerollReserved(crashed.f.chat), false);
      const recovered = await agent.rerollDraft({sourceDraftId: crashed.draft.id, source: 'whatsapp', requestId: 'cmd-after-crash'});
      assert.equal(recovered.outcome, 'COMPLETED');
      agent.stop();
    } finally { reopened.close(); }
  } finally { fs.rmSync(crashed.f.dir, {recursive: true, force: true}); }
});

test('notification failure keeps the replacement and does not publish it twice', async () => {
  let deliveries = 0;
  const x = harness({
    deliver: async () => {
      deliveries += 1;
      return {status: 'failed', whatsappId: null, attempted: false};
    }
  });
  try {
    const result = await x.agent.rerollDraft({sourceDraftId: x.draft.id, source: 'dashboard', requestId: 'dash-notify'});
    assert.equal(result.outcome, 'NOTIFICATION_FAILED');
    assert.equal(x.f.db.draft(x.draft.id).status, 'stale');
    assert.equal(x.f.db.draft(result.replacementDraftId).status, 'active');
    const again = await x.agent.rerollDraft({sourceDraftId: x.draft.id, source: 'dashboard', requestId: 'dash-notify'});
    assert.equal(again.duplicate, true);
    assert.equal(deliveries, 1);
    assert.equal(x.f.db.outboxFor(result.replacementDraftId).status, 'failed');
  } finally { x.agent.stop(); x.f.close(); }
});

test('a stale replacement is not published and an uncertain notification is not retried', async () => {
  const stale = harness({
    deliver: async (_draft, opts) => {
      stale.agent.onIncoming(incoming(stale.f.chat, 'm-new', 'Nuevo mensaje'));
      if (!opts.beforeSend()) return {status: 'stale', attempted: false};
      return {status: 'notified', whatsappId: 'should-not-send', attempted: true};
    }
  });
  try {
    const result = await stale.agent.rerollDraft({sourceDraftId: stale.draft.id, source: 'whatsapp', requestId: 'cmd-stale-note'});
    assert.equal(result.outcome, 'CONTEXT_CHANGED');
    assert.equal(stale.sent.length, 0);
    const replacement = stale.f.db.draft(result.replacementDraftId);
    assert.equal(replacement.status, 'stale');
    assert.equal(stale.f.db.outboxFor(replacement.id).status, 'suppressed');
  } finally { stale.agent.stop(); stale.f.close(); }

  let attempts = 0;
  const unknown = harness({
    deliver: async () => {
      attempts += 1;
      return {status: 'failed', attempted: true};
    }
  });
  try {
    const result = await unknown.agent.rerollDraft({sourceDraftId: unknown.draft.id, source: 'dashboard', requestId: 'dash-unknown'});
    assert.equal(result.outcome, 'NOTIFICATION_UNKNOWN');
    unknown.f.db.close();
    const reopened = new Store(unknown.f.filename, {driver: 'builtin'});
    try {
      assert.equal(reopened.outboxFor(result.replacementDraftId).status, 'uncertain');
      assert.equal(reopened.draftsFor(unknown.f.chat).length, 2);
      const agent = new DatingAgent({
        db: reopened, drafts: unknown.agent.drafts, config: unknown.agent.config, logger: quietLogger(),
        ai: {generate: async () => fresh}, setTimer() { return 1; }, clearTimer() {}, now: () => Date.now()
      });
      const replay = await agent.rerollDraft({sourceDraftId: unknown.draft.id, source: 'dashboard', requestId: 'dash-unknown'});
      assert.equal(replay.duplicate, true);
      assert.equal(attempts, 1);
      agent.stop();
    } finally { reopened.close(); }
  } finally { fs.rmSync(unknown.f.dir, {recursive: true, force: true}); }
});

test('a voice note during reroll keeps a generation cue, and an unusable notification id still leaves the draft reviewable', async () => {
  const voice = harness();
  try {
    voice.agent.config = {...voice.agent.config, incomingVoiceEnabled: true};
    voice.agent.beginRerollHold(voice.f.chat);
    assert.equal(voice.agent.onIncomingAudio({
      chatId: voice.f.chat, whatsappId: 'voice-during-reroll', timestamp: 123, seconds: 3,
      getMedia: async () => null
    }), true);
    assert.equal(voice.f.db.generationCue(voice.f.chat).revision, voice.f.db.revision(voice.f.chat));
    assert.equal(voice.f.db.draft(voice.draft.id).status, 'stale');
    await voice.agent.drain();
  } finally { voice.agent.stop(); voice.f.close(); }

  const unbound = harness({
    deliver: async () => ({status: 'notified', whatsappId: 'local-draft-reroll', attempted: true})
  });
  try {
    const result = await unbound.agent.rerollDraft({sourceDraftId: unbound.draft.id, source: 'dashboard', requestId: 'dash-unbind'});
    assert.equal(result.outcome, 'NOTIFICATION_UNKNOWN');
    assert.equal(unbound.f.db.draft(result.replacementDraftId).status, 'active');
    assert.equal(unbound.f.db.draft(result.replacementDraftId).notification_whatsapp_id, null);
    assert.equal(unbound.f.db.outboxFor(result.replacementDraftId).status, 'uncertain');
  } finally { unbound.agent.stop(); unbound.f.close(); }
});

test('draft notification formatting keeps the reroll footer off until the flag is on', () => {
  const plain = formatDraft({id: 86, options: suggested.options}, 'Monwar');
  assert.match(plain, /↪ Reply \*1 \/ 2 \/ 3\* to send/);
  assert.equal(plain.includes('*0* Reroll'), false);
  const shown = formatDraft({id: 87, options: fresh.options, rerolledFrom: 86, rerollEnabled: true}, 'Monwar');
  assert.match(shown, /\*MONWAR\* · #87/);
  assert.match(shown, /_Rerolled from #86_/);
  assert.match(shown, /\*0\* Reroll/);
});
