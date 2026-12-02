'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const {publicOutcome} = require('./approval');
const {publicReroll} = require('./reroll');

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function authorized(header, token) {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(String(header || ''));
  if (actual.length !== expected.length) {
    crypto.timingSafeEqual(expected, expected);
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

function send(res, httpStatus, body) {
  const payload = JSON.stringify(body);
  res.writeHead(httpStatus, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function startApprovalBridge({token, port, approve, reroll = null, log = console}) {
  if (!token || token.length < 16) throw new Error('Dashboard agent token is too short');
  const server = http.createServer(async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      send(res, 403, {ok: false, code: 'UNAUTHORIZED'});
      return;
    }
    const match = String(req.url || '').split('?')[0].match(/^\/internal\/drafts\/(\d+)\/(send|reroll)$/);
    if (req.method !== 'POST' || !match) {
      send(res, 404, {ok: false, code: 'NOT_FOUND'});
      return;
    }
    if (!authorized(req.headers.authorization, token)) {
      send(res, 401, {ok: false, code: 'UNAUTHORIZED'});
      return;
    }
    const key = String(req.headers['idempotency-key'] || '');
    if (!/^[A-Za-z0-9._:-]{8,80}$/.test(key)) {
      send(res, 422, {ok: false, code: 'INVALID_OPTION'});
      return;
    }
    let raw = '';
    try {
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) {
          send(res, 413, {ok: false, code: 'INVALID_OPTION'});
          return;
        }
      }
    } catch (error) {
      log.warn?.(`Dashboard approval body failed (${error.message})`);
      send(res, 400, {ok: false, code: 'INVALID_OPTION'});
      return;
    }
    let body;
    try { body = raw ? JSON.parse(raw) : {}; }
    catch {
      send(res, 422, {ok: false, code: 'INVALID_OPTION'});
      return;
    }
    if (match[2] === 'reroll') {
      if (body?.option != null || ['chatId', 'phone', 'contact', 'prompt', 'model', 'transcript', 'apiKey', 'history'].some((field) => field in (body || {}))) {
        send(res, 422, {ok: false, code: 'UNAUTHORIZED'});
        return;
      }
      if (typeof reroll !== 'function') {
        send(res, 503, {ok: false, code: 'WHATSAPP_UNAVAILABLE'});
        return;
      }
      try {
        const result = await reroll({draftId: Number(match[1]), requestId: key});
        const outcome = publicReroll(result || {outcome: 'WHATSAPP_UNAVAILABLE'});
        send(res, outcome.http, outcome);
      } catch (error) {
        log.error?.(`Dashboard reroll failed (${error.message})`);
        send(res, 502, {ok: false, code: 'GENERATION_FAILED'});
      }
      return;
    }
    const option = body?.option;
    if (![1, 2, 3].includes(option)) {
      send(res, 422, {ok: false, code: 'INVALID_OPTION'});
      return;
    }
    try {
      const result = await approve({
        draftId: Number(match[1]),
        option,
        approvalEventId: `dash:${key}`
      });
      const outcome = publicOutcome(result || {ok: false, code: 'whatsapp-unavailable'});
      send(res, outcome.http, {ok: outcome.code === 'SENT', code: outcome.code, draftStatus: result?.draft?.status || null});
    } catch (error) {
      log.error?.(`Dashboard approval failed (${error.message})`);
      send(res, 202, {ok: false, code: 'UNKNOWN_OUTCOME'});
    }
  });
  server.listen(port, '127.0.0.1');
  return server;
}

module.exports = {startApprovalBridge, isLoopback};
