'use strict';
const fs = require('node:fs');

const QUIET_OUTCOMES = new Set([
  'GENERATING', 'DRAFT_BUSY', 'DRAFT_NOT_SENDABLE', 'CONTEXT_CHANGED', 'UNAUTHORIZED'
]);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestKey(source, requestId) {
  return `${source === 'dashboard' ? 'dash' : 'wa'}:${requestId}`;
}

function publicReroll(result) {
  const code = result?.outcome || 'GENERATION_FAILED';
  const http = {
    GENERATING: 202,
    COMPLETED: 200,
    NO_REPLY: 200,
    DRAFT_NOT_SENDABLE: 409,
    DRAFT_BUSY: 409,
    CONTEXT_CHANGED: 409,
    CONTACT_DISABLED: 403,
    RATE_LIMITED: 429,
    GENERATION_FAILED: 502,
    NOTIFICATION_FAILED: 200,
    NOTIFICATION_UNKNOWN: 202,
    UNAUTHORIZED: 401,
    REROLL_DISABLED: 403,
    WHATSAPP_UNAVAILABLE: 503
  }[code] || 409;
  return {
    http,
    outcome: code,
    ok: code === 'COMPLETED' || code === 'NOTIFICATION_FAILED' || code === 'NOTIFICATION_UNKNOWN',
    sourceDraftId: result?.sourceDraftId ?? null,
    replacementDraftId: result?.replacementDraftId ?? null,
    requestId: result?.requestId ?? null,
    duplicate: Boolean(result?.duplicate)
  };
}

function fromJob(job, requestId) {
  let outcome = job.outcome;
  if (!outcome && job.status === 'reserved') outcome = 'GENERATING';
  if (!outcome && job.status === 'completed') outcome = 'COMPLETED';
  if (!outcome && job.status === 'no_reply') outcome = 'NO_REPLY';
  if (!outcome && job.status === 'context_changed') outcome = 'CONTEXT_CHANGED';
  if (!outcome) outcome = 'GENERATION_FAILED';
  return {
    outcome,
    sourceDraftId: job.source_draft_id,
    replacementDraftId: job.replacement_draft_id || null,
    requestId,
    jobId: job.id,
    duplicate: true,
    quiet: true
  };
}

function failureText(outcome, draftId) {
  const id = draftId ? `Draft #${draftId}` : 'That draft';
  if (outcome === 'NO_REPLY') return `Reroll for ${id} found nothing to suggest. No replacement was created.`;
  if (outcome === 'RATE_LIMITED') return `Reroll for ${id} is cooling down. No replacement was created.`;
  if (outcome === 'REROLL_DISABLED') return `Reroll is turned off. ${id} was not changed.`;
  if (outcome === 'CONTACT_DISABLED') return `Reroll failed for ${id}. That contact is paused. No replacement was created.`;
  return `Reroll failed for ${id}. No replacement was created.`;
}

function mapReserve(code) {
  if (code === 'busy') return 'DRAFT_BUSY';
  if (code === 'paused') return 'CONTACT_DISABLED';
  if (code === 'rate-limited') return 'RATE_LIMITED';
  if (code === 'expired' || code === 'stale' || code === 'not-sendable' || code === 'unknown-notification') return 'DRAFT_NOT_SENDABLE';
  if (code === 'identity-mismatch') return 'DRAFT_NOT_SENDABLE';
  return 'DRAFT_NOT_SENDABLE';
}

async function settleJob(db, key, requestId, timeoutMs = 90000) {
  const started = Date.now();
  let job = db.rerollJobByKey(key);
  while (job?.status === 'reserved' && Date.now() - started < timeoutMs) {
    await delay(25);
    job = db.rerollJobByKey(key);
  }
  if (!job) return {outcome: 'GENERATION_FAILED', requestId, duplicate: true, quiet: true};
  if (job.status === 'reserved') return {...fromJob(job, requestId), outcome: 'GENERATING'};
  return fromJob(job, requestId);
}

async function rerollDraft({
  db, ai, drafts, agent = null, config, logger = console,
  sourceDraftId, source, requestId, now = () => new Date().toISOString()
}) {
  if (source !== 'whatsapp' && source !== 'dashboard') return {outcome: 'UNAUTHORIZED', requestId};
  if (!requestId || !Number.isInteger(sourceDraftId)) return {outcome: 'DRAFT_NOT_SENDABLE', requestId, quiet: true};
  const key = requestKey(source, requestId);
  const prior = db.rerollJobByKey(key);
  if (prior) return prior.status === 'reserved' ? settleJob(db, key, requestId) : fromJob(prior, requestId);
  const stamp = now();
  if (config?.draftRerollEnabled !== true) {
    const draft = db.draft(sourceDraftId);
    const job = db.recordRejectedReroll({
      requestKey: key, source, sourceDraftId, chatId: draft?.chat_id || '', outcome: 'REROLL_DISABLED', now: stamp
    });
    return announce({
      db, drafts, logger, source, requestId, jobId: job?.id,
      outcome: 'REROLL_DISABLED', sourceDraftId
    });
  }
  let reserved;
  try {
    reserved = db.reserveReroll({
      requestKey: key,
      source,
      sourceDraftId,
      now: stamp,
      cooldownMs: config.draftRerollCooldownMs ?? 5000,
      hourlyLimit: config.draftRerollHourlyLimit ?? 10
    });
  } catch (error) {
    logger.error?.(`Reroll reserve failed (${error.message})`);
    return {outcome: 'DRAFT_BUSY', sourceDraftId, requestId};
  }
  if (!reserved.ok) {
    if (reserved.code === 'duplicate' && reserved.job) {
      return reserved.job.status === 'reserved' ? settleJob(db, key, requestId) : fromJob(reserved.job, requestId);
    }
    const outcome = mapReserve(reserved.code);
    logger.info?.(`Reroll rejected for draft #${sourceDraftId}: ${reserved.code}`);
    if (outcome === 'RATE_LIMITED') {
      return announce({
        db, drafts, logger, source, requestId, jobId: reserved.job?.id,
        outcome, sourceDraftId
      });
    }
    return {outcome, sourceDraftId, requestId, quiet: QUIET_OUTCOMES.has(outcome)};
  }
  const chatId = reserved.draft.chat_id;
  agent?.beginRerollHold?.(chatId);
  try {
    let previous = [];
    try { previous = JSON.parse(reserved.draft.options_json || '[]'); }
    catch { previous = []; }
    const prompt = fs.readFileSync(config.promptPath, 'utf8');
    const profile = JSON.parse(fs.readFileSync(config.profilePath, 'utf8'));
    const history = db.history(chatId, config.maxHistory || 30);
    logger.info?.(`Rerolling draft #${sourceDraftId} for ${chatId}`);
    let response;
    try {
      response = await ai.generate({history, prompt, profile, avoidOptions: previous});
    } catch (error) {
      db.releaseReroll(reserved.jobId, 'failed', 'GENERATION_FAILED', now());
      logger.error?.(`Reroll generation failed for draft #${sourceDraftId} (${error.message})`);
      return announce({
        db, drafts, logger, source, requestId, jobId: reserved.jobId,
        outcome: 'GENERATION_FAILED', sourceDraftId
      });
    }
    if (!response?.should_reply) {
      db.releaseReroll(reserved.jobId, 'no_reply', 'NO_REPLY', now());
      logger.info?.(`Reroll for draft #${sourceDraftId} returned no reply`);
      return announce({
        db, drafts, logger, source, requestId, jobId: reserved.jobId,
        outcome: 'NO_REPLY', sourceDraftId
      });
    }
    if (agent?.dropInFlight?.has(chatId)) {
      db.releaseReroll(reserved.jobId, 'context_changed', 'CONTEXT_CHANGED', now());
      logger.info?.(`Reroll for draft #${sourceDraftId} stopped because the owner replied; the current draft stays sendable`);
      return announce({
        db, drafts, logger, source, requestId, jobId: reserved.jobId,
        outcome: 'CONTEXT_CHANGED', sourceDraftId, quiet: true
      });
    }
    const expiresAt = new Date(Date.parse(now()) + (config.draftTtlMinutes || 100800) * 60000).toISOString();
    let committed;
    try {
      committed = db.commitReroll({
        jobId: reserved.jobId,
        requestKey: key,
        options: response.options,
        model: response.model,
        usage: response.usage,
        expiresAt,
        now: now()
      });
    } catch (error) {
      db.releaseReroll(reserved.jobId, 'failed', 'GENERATION_FAILED', now());
      logger.error?.(`Reroll commit failed for draft #${sourceDraftId} (${error.message})`);
      return announce({
        db, drafts, logger, source, requestId, jobId: reserved.jobId,
        outcome: 'GENERATION_FAILED', sourceDraftId
      });
    }
    if (!committed.ok) {
      const outcome = committed.code === 'paused' ? 'CONTACT_DISABLED' : 'CONTEXT_CHANGED';
      db.releaseReroll(reserved.jobId, outcome === 'CONTACT_DISABLED' ? 'failed' : 'context_changed', outcome, now());
      logger.info?.(`Reroll for draft #${sourceDraftId} was not committed (${committed.code})`);
      return announce({
        db, drafts, logger, source, requestId, jobId: reserved.jobId,
        outcome, sourceDraftId, quiet: QUIET_OUTCOMES.has(outcome)
      });
    }
    const published = await publishReplacement({
      db, drafts, agent, config, logger, now,
      draft: committed.draft,
      sourceDraftId
    });
    db.setRerollOutcome(reserved.jobId, published.outcome);
    return {...published, sourceDraftId, requestId, jobId: reserved.jobId};
  } finally {
    agent?.endRerollHold?.(chatId);
  }
}

async function publishReplacement({db, drafts, agent, config, logger, now, draft, sourceDraftId}) {
  const current = () => db.replacementCurrent(draft.id, now());
  if (!current()) {
    db.markOutbox(draft.id, 'suppressed', {reason: 'stale'});
    logger.info?.(`Suppressed stale notification for draft #${draft.id}`);
    return {outcome: 'CONTEXT_CHANGED', replacementDraftId: draft.id, quiet: true};
  }
  const existing = db.outboxFor(draft.id);
  if (existing && ['sent', 'uncertain', 'suppressed', 'failed'].includes(existing.status)) {
    const outcome = existing.status === 'sent'
      ? 'COMPLETED'
      : existing.status === 'uncertain'
        ? 'NOTIFICATION_UNKNOWN'
        : existing.status === 'failed'
          ? 'NOTIFICATION_FAILED'
          : 'CONTEXT_CHANGED';
    return {outcome, replacementDraftId: draft.id, duplicate: true, quiet: true};
  }
  let options = [];
  try { options = JSON.parse(draft.options_json || '[]'); }
  catch { options = []; }
  const history = db.history(draft.chat_id, config.maxHistory || 30);
  const lastIncoming = [...history].reverse().find((message) => message.direction === 'incoming')?.body || '';
  const voiceTranscript = history.filter((message) => message.source_type === 'voice' && message.transcription_status === 'complete')
    .map((message) => message.body).join('\n');
  const delivery = await drafts.deliver({
    ...draft,
    options,
    rerolledFrom: sourceDraftId,
    rerollEnabled: true
  }, {
    label: agent?.contactName?.(draft.chat_id) || '',
    recentIncoming: lastIncoming,
    voiceTranscript,
    beforeSend: current,
    reportAttempt: true
  });
  if (delivery?.status === 'notified' && delivery.whatsappId) {
    const bound = db.activateDraft(draft.id, delivery.whatsappId, draft.expires_at)
      || db.attachNotification(draft.id, delivery.whatsappId);
    if (bound) {
      db.markOutbox(draft.id, 'sent', {whatsappId: delivery.whatsappId});
      logger.info?.(`Draft #${draft.id} replaced #${sourceDraftId}`);
      return {outcome: 'COMPLETED', replacementDraftId: draft.id};
    }
    if (current()) db.markReadyWithoutNotification(draft.id);
    db.markOutbox(draft.id, 'uncertain', {whatsappId: delivery.whatsappId, reason: 'bind-failed'});
    logger.error?.(`Draft #${draft.id} notification id was not stored. No second notification will be sent.`);
    return {outcome: 'NOTIFICATION_UNKNOWN', replacementDraftId: draft.id};
  }
  if (delivery?.status === 'stale') {
    db.markOutbox(draft.id, 'suppressed', {reason: 'stale'});
    logger.info?.(`Suppressed stale notification for draft #${draft.id}`);
    return {outcome: 'CONTEXT_CHANGED', replacementDraftId: draft.id, quiet: true};
  }
  if (delivery?.attempted) {
    if (current()) db.markReadyWithoutNotification(draft.id);
    db.markOutbox(draft.id, 'uncertain', {reason: 'unconfirmed'});
    logger.error?.(`Draft #${draft.id} notification outcome is uncertain. It will not be sent again.`);
    return {outcome: 'NOTIFICATION_UNKNOWN', replacementDraftId: draft.id};
  }
  if (current()) db.markReadyWithoutNotification(draft.id);
  db.markOutbox(draft.id, 'failed', {reason: delivery?.status || 'failed'});
  logger.error?.(`Draft #${draft.id} was saved but its notification was not published.`);
  return {outcome: 'NOTIFICATION_FAILED', replacementDraftId: draft.id};
}

async function announce({db, drafts, logger, source, requestId, jobId, outcome, sourceDraftId, quiet = false}) {
  const result = {outcome, sourceDraftId, requestId, jobId, quiet: quiet || QUIET_OUTCOMES.has(outcome)};
  if (result.quiet || source !== 'whatsapp') return result;
  const job = jobId ? db.rerollJobByKey(requestKey(source, requestId)) : null;
  if (job?.owner_notified) return {...result, duplicate: true, quiet: true};
  try {
    await drafts.notifyOwner(failureText(outcome, sourceDraftId));
    if (jobId) db.markRerollNotified(jobId);
  } catch (error) {
    logger.error?.(`Reroll notice failed (${error.message})`);
  }
  return result;
}

module.exports = {rerollDraft, publicReroll, requestKey};
