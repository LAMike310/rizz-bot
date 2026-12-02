'use strict';
const {formatConfirmation, formatRejection} = require('./drafts');

function publicOutcome(result) {
  const status = result?.draft?.status || '';
  const code = result?.code;
  if (result?.ok && code === 'sent') return {http: 200, code: 'SENT'};
  if (code === 'duplicate-approval') {
    if (status === 'sent') return {http: 200, code: 'SENT'};
    if (status === 'sending') return {http: 202, code: 'IN_PROGRESS'};
    if (status === 'uncertain') return {http: 202, code: 'UNKNOWN_OUTCOME'};
    return {http: 409, code: 'DRAFT_NOT_SENDABLE'};
  }
  if (code === 'sending' || code === 'lost-race') {
    if (status === 'uncertain') return {http: 202, code: 'UNKNOWN_OUTCOME'};
    if (status === 'sent') return {http: 409, code: 'DRAFT_NOT_SENDABLE'};
    return {http: 202, code: 'IN_PROGRESS'};
  }
  if (code === 'uncertain' || code === 'unknown') return {http: 202, code: 'UNKNOWN_OUTCOME'};
  if (code === 'invalid-option' || code === 'missing-option' || code === 'invalid' || code === 'unquoted') {
    return {http: 422, code: 'INVALID_OPTION'};
  }
  if (code === 'paused') return {http: 403, code: 'CONTACT_DISABLED'};
  if (code === 'reroll-reserved') return {http: 409, code: 'DRAFT_BUSY'};
  if (code === 'unknown-notification' || code === 'draft-not-found') return {http: 404, code: 'DRAFT_NOT_FOUND'};
  if (code === 'identity-mismatch' || code === 'not-allowlisted' || code === 'missing-recipient' || code === 'owner-recipient') {
    return {http: 409, code: 'IDENTITY_MISMATCH'};
  }
  if (code === 'idempotency-conflict') return {http: 409, code: 'DRAFT_NOT_SENDABLE'};
  if (code === 'whatsapp-unavailable' || code === 'owner-unavailable') return {http: 503, code: 'WHATSAPP_UNAVAILABLE'};
  if (code === 'send-disabled') return {http: 403, code: 'SEND_DISABLED'};
  return {http: 409, code: 'DRAFT_NOT_SENDABLE'};
}

// One send path for quoted WhatsApp approvals and the dashboard.
// The draft row is the only recipient authority. Caller-supplied phones and chat ids are ignored.
async function approveAndSendDraft({
  db, drafts, logger = console, now = () => new Date().toISOString(), contactName = () => 'contact',
  source, option, approvalEventId, draftId = null, notificationWhatsappId = '', ready = true
}) {
  const notify = source === 'whatsapp';
  if (source !== 'whatsapp' && source !== 'dashboard') return {ok: false, code: 'invalid'};
  if (!approvalEventId || ![1, 2, 3].includes(option)) {
    return {ok: false, code: source === 'dashboard' ? 'invalid-option' : 'invalid'};
  }
  if (source === 'whatsapp' && !notificationWhatsappId) {
    logger.info?.(`Unquoted ${option} was ignored`);
    await drafts.notifyOwner('Reply 1, 2, or 3 on the draft itself. Nothing was sent.');
    return {ok: false, code: 'unquoted'};
  }
  if (source === 'dashboard' && !Number.isInteger(draftId)) return {ok: false, code: 'draft-not-found'};
  const stamp = now();
  const canSend = drafts.canSendToContact() === true;
  let claimed;
  try {
    claimed = db.claimApproval({
      notificationWhatsappId,
      approvalWhatsappId: approvalEventId,
      option,
      now: stamp,
      dryRun: !canSend || ready !== true,
      source,
      draftId: source === 'dashboard' ? draftId : null
    });
  } catch (error) {
    logger.error?.(`Approval claim failed (${error.message}). Nothing was sent.`);
    return {ok: false, code: 'whatsapp-unavailable'};
  }
  if (!claimed.ok) {
    logger.info?.(`Rejected approval ${approvalEventId}: ${claimed.code}`);
    if (notify && claimed.draft && claimed.code !== 'duplicate-approval') {
      await drafts.notifyOwner(formatRejection(claimed.draft, claimed.code));
    }
    return claimed;
  }
  if (claimed.dryRun) {
    if (!canSend) {
      logger.info?.(`Approval matched draft #${claimed.draft.id} option ${option}; sending is disabled`);
      if (notify) await drafts.notifyOwner(`Draft #${claimed.draft.id} — option ${option} recognized. Sending is disabled. Nothing was sent.`);
      return {ok: false, code: 'send-disabled', draft: claimed.draft};
    }
    logger.info?.(`Approval matched draft #${claimed.draft.id}; WhatsApp is not ready`);
    if (notify) await drafts.notifyOwner(formatRejection(claimed.draft, 'unavailable'));
    return {ok: false, code: 'whatsapp-unavailable', draft: claimed.draft};
  }
  if (!db.isEnabled(claimed.chatId)) {
    db.abortUnsent(claimed.draft.id);
    logger.info?.(`Approval matched draft #${claimed.draft.id}; contact is paused`);
    if (notify) await drafts.notifyOwner(formatRejection(claimed.draft, 'paused'));
    return {ok: false, code: 'paused', draft: db.draft(claimed.draft.id)};
  }
  try {
    const sent = await drafts.sendApproved({chatId: claimed.chatId, text: claimed.text});
    if (!sent.ok) {
      // These returns happen before client.sendMessage. Keep the uncertain state for a call that may have reached WhatsApp.
      const neverSent = sent.reason === 'not-allowlisted' || sent.reason === 'missing-recipient'
        || sent.reason === 'owner-recipient' || sent.reason === 'empty-text'
        || sent.reason === 'send-disabled' || sent.reason === 'owner-unavailable';
      if (neverSent) db.abortUnsent(claimed.draft.id);
      else db.markUncertain(claimed.draft.id);
      logger.error?.(`Approved send refused (${sent.reason})`);
      if (notify) await drafts.notifyOwner(formatRejection(claimed.draft, neverSent ? 'paused' : 'uncertain'));
      return {ok: false, code: sent.reason, draft: db.draft(claimed.draft.id)};
    }
    let saved = false;
    try {
      saved = db.markSent(claimed.draft.id, sent.whatsappId, stamp);
    } catch (error) {
      db.markUncertain(claimed.draft.id);
      logger.error?.(`Approved send was not recorded (${error.message}). No automatic retry.`);
      if (notify) await drafts.notifyOwner(formatRejection(claimed.draft, 'uncertain'));
      return {ok: false, code: 'uncertain', draft: db.draft(claimed.draft.id)};
    }
    if (!saved) {
      db.markUncertain(claimed.draft.id);
      logger.error?.(`Approved send for draft #${claimed.draft.id} could not be recorded. No automatic retry.`);
      if (notify) await drafts.notifyOwner(formatRejection(claimed.draft, 'uncertain'));
      return {ok: false, code: 'uncertain', draft: db.draft(claimed.draft.id)};
    }
    const row = db.draft(claimed.draft.id);
    if (notify) await drafts.notifyOwner(formatConfirmation(row, contactName(row.chat_id)));
    logger.info?.(`Draft #${row.id} option ${option} sent to ${row.chat_id}`);
    return {ok: true, code: 'sent', draft: row};
  } catch (error) {
    db.markUncertain(claimed.draft.id);
    logger.error?.(`Approved send unconfirmed (${error.message}). No automatic retry.`);
    if (notify) await drafts.notifyOwner(formatRejection(claimed.draft, 'uncertain'));
    return {ok: false, code: 'uncertain', draft: db.draft(claimed.draft.id)};
  }
}

module.exports = {approveAndSendDraft, publicOutcome};
