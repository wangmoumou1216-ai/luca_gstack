import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_RECORDS = 200_000;
export const MAX_NATIVE_PROMPT_BYTES = 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class NativeEventAttestationError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'NativeEventAttestationError';
    this.code = code;
    if (details) this.details = details;
  }
}

// `details.next_native_turn_differs` is set at exactly the two sites where the first
// root human event after the durable cursor is a genuine, different turn. The source
// is append-only and candidates queue in arrival order, so that fact proves the
// candidate was never a human turn: harness-synthesised prompts (background-task
// notifications, cross-session messages) reach UserPromptSubmit but are recorded only
// as queue-operation/attachment rows. Integrity failures that share the MISMATCH code
// (anchor provenance, source/anchor text, current-event identity) must never carry it,
// and neither may "not yet visible": a non-final candidate with no human event after
// the cursor leaves the final candidate nothing to attest either, so marking it could
// only widen the skip surface without ever enabling recovery.
function fail(code, message, details = null) {
  throw new NativeEventAttestationError(code, message, details);
}

function canonicalRegularFile(inputPath) {
  const absolute = resolve(String(inputPath || ''));
  let lst;
  try { lst = lstatSync(absolute, { bigint: true }); }
  catch (error) {
    if (error?.code === 'ENOENT') fail('SOURCE_NOT_VISIBLE', 'native event source is not visible');
    throw error;
  }
  if (lst.isSymbolicLink()) fail('SYMLINK_SOURCE', 'native event source must not be a symlink');
  if (!lst.isFile()) fail('SOURCE_TYPE', 'native event source must be a regular file');
  const canonical = realpathSync(absolute);
  if (canonical !== absolute) fail('SYMLINK_SOURCE', 'native event source path is not canonical');
  let fd;
  try { fd = openSync(canonical, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0)); }
  catch (error) {
    if (error?.code === 'ELOOP') fail('SYMLINK_SOURCE', 'native event source must not be a symlink');
    throw error;
  }
  const st = fstatSync(fd, { bigint: true });
  if (st.dev !== lst.dev || st.ino !== lst.ino || !st.isFile()) {
    closeSync(fd);
    fail('SOURCE_DRIFT', 'native event source identity changed during open');
  }
  if (st.size > BigInt(MAX_SOURCE_BYTES)) {
    closeSync(fd);
    fail('SOURCE_LIMIT', `native event source exceeds ${MAX_SOURCE_BYTES} bytes`);
  }
  return {
    path: canonical,
    stat: {
      dev: st.dev.toString(),
      ino: st.ino.toString(),
      size: Number(st.size),
      mtimeNs: st.mtimeNs.toString(),
      ctimeNs: st.ctimeNs.toString(),
    },
    fd,
  };
}

function runtimeHome() {
  let home = '';
  try { home = userInfo().homedir; } catch { }
  if (!home) fail('SOURCE_ROOT', 'operating-system user home is unavailable');
  return resolve(home);
}

function insidePath(candidate, root) {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function canonicalDirectory(inputPath, label) {
  const absolute = resolve(String(inputPath || ''));
  let canonical;
  try { canonical = realpathSync(absolute); }
  catch (error) {
    if (error?.code === 'ENOENT') fail('SOURCE_NOT_VISIBLE', `${label} does not exist`);
    throw error;
  }
  if (canonical !== absolute) fail('SYMLINK_SOURCE', `${label} must be canonical`);
  return canonical;
}

// AIHub Direct uses a separate Codex home. Keep the source-root boundary strict:
// the default home and Luca's own per-provider homes are trusted, arbitrary
// CODEX_HOME paths are not.
export function resolveCodexHome(explicitHome = '', osHome = runtimeHome()) {
  const userHome = resolve(osHome);
  const defaultHome = join(userHome, '.codex');
  const requestedHome = explicitHome ? resolve(String(explicitHome)) : defaultHome;
  const canonicalHome = canonicalDirectory(requestedHome, 'Codex home');
  if (requestedHome === defaultHome) return canonicalHome;

  const trustedRoot = canonicalDirectory(join(userHome, '.luca', 'codex'), 'Luca Codex home root');
  if (!insidePath(canonicalHome, trustedRoot)) {
    fail('SOURCE_ROOT', 'CODEX_HOME must be ~/.codex or a canonical ~/.luca/codex child');
  }
  return canonicalHome;
}

const hostSourceScopes = new WeakSet();

export function hostLaunchJournalRoot(gstackRoot) {
  const root = realpathSync(resolve(gstackRoot));
  const ownRoot = realpathSync(fileURLToPath(new URL('../../..', import.meta.url)));
  if (root !== ownRoot && /^\/private\/tmp\/host-launch-[^/]+\/gstack$/.test(root)) {
    return join(root, '.claude', 'host-launch');
  }
  return join(runtimeHome(), '.codex', 'luca-child-project', 'host-launch',
    createHash('sha256').update(root).digest('hex'));
}

export function assertHostLaunchJournal(gstackRoot, journal) {
  const root = realpathSync(resolve(gstackRoot));
  const expected = hostLaunchJournalRoot(root);
  if (journal !== expected) fail('SOURCE_ROOT', 'host source journal path changed');
  const fixture = expected === join(root, '.claude', 'host-launch');
  const paths = fixture ? [expected] : [
    join(runtimeHome(), '.codex'),
    join(runtimeHome(), '.codex', 'luca-child-project'),
    join(runtimeHome(), '.codex', 'luca-child-project', 'host-launch'),
    expected,
  ];
  for (const path of paths) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path
        || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
      fail('SOURCE_ROOT', 'host source journal is not protected');
    }
  }
}

// Internal framework projection, never an environment/renderer supplied grant.
export function readHostLaunchSourceScope(gstackRoot, sessionId) {
  const root = realpathSync(resolve(gstackRoot));
  if (!/^[\w-]{1,36}$/.test(String(sessionId))) return null;
  let state;
  try { state = JSON.parse(readFileSync(join(root, '.claude', `.session-project-${sessionId}`), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const ref = state.host_launch_source;
  if (!ref) return null;
  if (!/^[a-f\d-]{36}$/i.test(String(ref.launch_id)) || state.session_id !== sessionId) fail('SOURCE_ROOT', 'invalid host source reference');
  const journal = hostLaunchJournalRoot(root);
  assertHostLaunchJournal(root, journal);
  const file = join(journal, `${ref.launch_id}.source.json`);
  const receiptStat = statSync(file);
  if (!receiptStat.isFile() || receiptStat.uid !== process.getuid() || (receiptStat.mode & 0o077) !== 0) {
    fail('SOURCE_ROOT', 'host source receipt is not protected');
  }
  if (realpathSync(file) !== file) fail('SOURCE_ROOT', 'host source receipt is not canonical');
  const bytes = readFileSync(file);
  if (bytes.length > 16384) fail('SOURCE_ROOT', 'host source receipt exceeds bound');
  if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) fail('SOURCE_ROOT', 'host source receipt changed');
  const grant = JSON.parse(bytes);
  if (grant.schemaVersion !== 1 || grant.sessionId !== sessionId || grant.launchId !== ref.launch_id || grant.provider !== 'codex'
      || grant.cwd !== root || !grant.sourceRoot) fail('SOURCE_ROOT', 'host source scope mismatch');
  const identity = statSync(grant.sourceRoot.realpath);
  if (!identity.isDirectory() || realpathSync(grant.sourceRoot.realpath) !== grant.sourceRoot.realpath
      || String(identity.dev) !== String(grant.sourceRoot.dev) || String(identity.ino) !== String(grant.sourceRoot.ino)) {
    fail('SOURCE_ROOT', 'host source root identity changed');
  }
  hostSourceScopes.add(grant);
  return grant;
}

function boundedCodexSource(candidate, explicitHome, allowTestSourceRoot, hostSourceScope = null) {
  if (hostSourceScope && (!hostSourceScopes.has(hostSourceScope)
      || hostSourceScope.sessionId !== candidate.session_id || hostSourceScope.cwd !== candidate.cwd
      || (explicitHome ? resolve(String(explicitHome)) : resolveCodexHome()) !== hostSourceScope.sourceRoot.realpath)) fail('SOURCE_ROOT', 'unverified host source scope');
  const home = hostSourceScope ? hostSourceScope.sourceRoot.realpath : allowTestSourceRoot
    ? resolve(String(explicitHome || ''))
    : resolveCodexHome(explicitHome);
  if (allowTestSourceRoot && !explicitHome) fail('SOURCE_ROOT', 'test Codex source root is missing');
  const canonicalHome = allowTestSourceRoot
    ? canonicalDirectory(home, 'Codex home')
    : home;
  const sessions = join(canonicalHome, 'sessions');
  let canonicalSessions;
  try { canonicalSessions = realpathSync(sessions); }
  catch (error) {
    if (error?.code === 'ENOENT') fail('SOURCE_NOT_VISIBLE', 'Codex sessions root does not exist');
    throw error;
  }
  if (canonicalSessions !== sessions) fail('SYMLINK_SOURCE', 'Codex sessions root must be canonical');

  const matches = [];
  const descend = (directory, depth) => {
    // Stream the full date tree: stopping at a historical count loses uniqueness evidence.
    const entries = opendirSync(directory);
    try {
      let entry;
      while ((entry = entries.readSync()) !== null) {
        const full = join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (depth < 3) {
          const validDirectory = depth === 0 ? /^\d{4}$/.test(entry.name)
            : depth === 1 ? /^(?:0[1-9]|1[0-2])$/.test(entry.name)
              : /^(?:0[1-9]|[12]\d|3[01])$/.test(entry.name);
          if (entry.isDirectory() && validDirectory) descend(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!entry.name.startsWith('rollout-') || !entry.name.endsWith(`-${candidate.session_id}.jsonl`)) continue;
        matches.push(full);
        if (matches.length > 1) fail('SOURCE_AMBIGUOUS', 'multiple Codex rollouts match the native session');
      }
    } finally { entries.closeSync(); }
  };
  descend(canonicalSessions, 0);
  if (matches.length !== 1) fail('SOURCE_NOT_VISIBLE', 'no canonical Codex rollout matches the native session');
  return canonicalRegularFile(matches[0]);
}

function canonicalClaudeProjectsRoot() {
  const configRoot = join(runtimeHome(), '.claude');
  let canonicalConfig;
  try { canonicalConfig = realpathSync(configRoot); }
  catch { fail('SOURCE_ROOT', 'Claude runtime root is not visible'); }
  if (canonicalConfig !== configRoot) fail('SYMLINK_SOURCE', 'Claude runtime root must be canonical');
  const projectsRoot = join(canonicalConfig, 'projects');
  let canonicalProjects;
  try { canonicalProjects = realpathSync(projectsRoot); }
  catch { fail('SOURCE_ROOT', 'Claude transcript root is not visible'); }
  if (canonicalProjects !== projectsRoot) fail('SYMLINK_SOURCE', 'Claude transcript root must be canonical');
  return canonicalProjects;
}

function validateClaudeTranscriptLocation(sourcePath, candidate) {
  const projectsRoot = canonicalClaudeProjectsRoot();
  const rel = relative(projectsRoot, sourcePath);
  const parts = rel.split(/[\\/]/);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || parts.length !== 2
      || !parts[0] || parts[0] === '.' || parts[0] === '..'
      || parts[1] !== `${candidate.session_id}.jsonl`) {
    fail('SOURCE_ROOT', 'Claude transcript is outside one canonical runtime project container');
  }
}

function sourceFor(candidate, transcriptPath, codexHome, allowTestSourceRoot, hostSourceScope = null) {
  if (candidate.harness === 'codex') {
    return boundedCodexSource(candidate, codexHome, allowTestSourceRoot, hostSourceScope);
  }
  if (candidate.harness === 'claude') {
    if (!transcriptPath) fail('SOURCE_NOT_VISIBLE', 'Claude transcript path is required');
    const source = canonicalRegularFile(transcriptPath);
    if (basename(source.path) !== `${candidate.session_id}.jsonl`) {
      closeSync(source.fd);
      fail('SESSION_MISMATCH', 'Claude transcript filename does not match the native session');
    }
    if (!allowTestSourceRoot) {
      try { validateClaudeTranscriptLocation(source.path, candidate); }
      catch (error) { closeSync(source.fd); throw error; }
    }
    return source;
  }
  fail('SOURCE_NOT_VISIBLE', 'native transcript path is required for this harness');
}

function recordsFromFile(source) {
  let bytes;
  try {
    bytes = readFileSync(source.fd);
    const after = fstatSync(source.fd, { bigint: true });
    if (after.dev.toString() !== source.stat.dev || after.ino.toString() !== source.stat.ino
        || Number(after.size) !== source.stat.size || bytes.length !== source.stat.size
        || after.mtimeNs.toString() !== source.stat.mtimeNs
        || after.ctimeNs.toString() !== source.stat.ctimeNs) {
      fail('SOURCE_DRIFT', 'native event source changed while being read');
    }
  } finally {
    try { closeSync(source.fd); } catch { }
  }
  if (bytes.length > MAX_SOURCE_BYTES) fail('SOURCE_LIMIT', 'native event source grew past the byte bound');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const records = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) continue;
    if (records.length >= MAX_RECORDS) fail('SOURCE_LIMIT', 'native event record bound exceeded');
    const lineBytes = bytes.subarray(start, index);
    start = index + 1;
    if (lineBytes.length === 0) continue;
    let value;
    try { value = JSON.parse(decoder.decode(lineBytes)); }
    catch { fail('UNKNOWN_SCHEMA', 'native event source contains invalid JSON or UTF-8'); }
    records.push({ value, start: start - lineBytes.length - 1, end: start, index: records.length });
  }
  if (start !== bytes.length) {
    fail('UNKNOWN_SCHEMA', 'native event source ends with an incomplete JSONL record');
  }
  return { records, bytes };
}

function promptBytes(candidate) {
  const integrity = candidate?.prompt_integrity;
  if (integrity?.encoding !== 'utf-8' || typeof integrity.bytes_base64 !== 'string') {
    fail('CANDIDATE_SCHEMA', 'candidate lacks exact UTF-8 prompt bytes');
  }
  if (!Number.isSafeInteger(integrity.byte_length) || integrity.byte_length < 0
      || integrity.byte_length > MAX_NATIVE_PROMPT_BYTES
      || integrity.bytes_base64.length > Math.ceil(MAX_NATIVE_PROMPT_BYTES / 3) * 4 + 4) {
    fail('SOURCE_LIMIT', `native prompt exceeds ${MAX_NATIVE_PROMPT_BYTES} bytes`);
  }
  const bytes = Buffer.from(integrity.bytes_base64, 'base64');
  const canonicalBase64 = bytes.toString('base64');
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (canonicalBase64 !== integrity.bytes_base64 || bytes.length !== integrity.byte_length || sha !== integrity.sha256) {
    fail('CANDIDATE_SCHEMA', 'candidate prompt integrity is invalid');
  }
  return bytes;
}

function strictCodexText(content, expectedType) {
  if (expectedType === 'input_text') return codexUserContent(content, false).text;
  if (expectedType === 'text') return codexUserContent(content, true).text;
  if (!Array.isArray(content) || content.length === 0) fail('UNKNOWN_SCHEMA', 'Codex message content schema is unknown');
  const parts = content.map((part) => {
    if (!part || part.type !== expectedType || typeof part.text !== 'string') {
      fail('UNKNOWN_SCHEMA', 'Codex message content part schema is unknown');
    }
    return part.text;
  });
  return parts.join('\n');
}

function codexImageDataUrl(value) {
  if (typeof value !== 'string') fail('UNKNOWN_SCHEMA', 'Codex image data is invalid');
  const data = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!data || Buffer.from(data[1], 'base64').toString('base64') !== data[1]) {
    fail('UNKNOWN_SCHEMA', 'Codex image data is invalid');
  }
  return createHash('sha256').update(value).digest('hex');
}

// Codex clipboard images are three source parts (opening wrapper, image, closing
// wrapper), but one local_image anchor part. Strip only that exact envelope;
// ordinary user text, including literal image tags, remains byte-significant.
// Never read the paths: they may be temporary/deleted and are provenance, not IO.
function codexUserContent(content, anchor) {
  if (!Array.isArray(content) || !content.length) fail('UNKNOWN_SCHEMA', 'Codex user content is empty');
  const texts = [], paths = [], imageOrder = [], skills = [];
  const textType = anchor ? 'text' : 'input_text';
  for (let index = 0; index < content.length; index += 1) {
    const part = content[index];
    if (anchor && part?.type === 'skill') {
      const keys = Object.keys(part).sort();
      if (JSON.stringify(keys) !== JSON.stringify(['name', 'path', 'type'])
          || typeof part.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(part.name)
          || typeof part.path !== 'string' || !isAbsolute(part.path)
          || /[\x00-\x1f<>]/.test(part.path)) {
        fail('UNKNOWN_SCHEMA', 'Codex structured skill descriptor is invalid');
      }
      skills.push({ name: part.name, path: part.path });
      continue;
    }
    if (anchor && part?.type === 'local_image') {
      if (typeof part.path !== 'string' || !isAbsolute(part.path) || /[\x00-\x1f"<>]/.test(part.path)) {
        fail('UNKNOWN_SCHEMA', 'Codex local image path is invalid');
      }
      paths.push(part.path);
      imageOrder.push(`local:${part.path}`);
      continue;
    }
    if (anchor && part?.type === 'image') {
      if (JSON.stringify(Object.keys(part).sort()) !== JSON.stringify(['image_url', 'type'])) {
        fail('UNKNOWN_SCHEMA', 'Codex direct image anchor schema is invalid');
      }
      const digest = codexImageDataUrl(part.image_url);
      imageOrder.push(`direct:${digest}`);
      continue;
    }
    if (!anchor && part?.type === 'input_image') {
      if (!['high', 'original'].includes(part.detail)) fail('UNKNOWN_SCHEMA', 'Codex direct image detail is unsupported');
      const digest = codexImageDataUrl(part.image_url);
      imageOrder.push(`direct:${digest}`);
      continue;
    }
    if (!anchor && content[index + 1]?.type === 'input_image'
        && part?.type === 'input_text' && typeof part.text === 'string'
        && part.text.startsWith('<image ')) {
      const match = part?.type === 'input_text' && typeof part.text === 'string'
        ? /^<image name=\[Image #(\d+)\] path="([^"<>\x00-\x1f]+)">$/.exec(part.text) : null;
      const image = content[index + 1], close = content[index + 2];
      if (!match || match[1] !== String(paths.length + 1) || !isAbsolute(match[2])
          || close?.type !== 'input_text' || close.text !== '</image>'
          || !['high', 'original'].includes(image.detail) || typeof image.image_url !== 'string') {
        fail('UNKNOWN_SCHEMA', 'Codex image envelope is invalid');
      }
      codexImageDataUrl(image.image_url);
      paths.push(match[2]);
      imageOrder.push(`local:${match[2]}`);
      index += 2;
      continue;
    }
    if (part?.type !== textType || typeof part.text !== 'string') {
      fail('UNKNOWN_SCHEMA', 'Codex user content part schema is unknown');
    }
    texts.push(part.text);
  }
  if (!texts.length) fail('UNKNOWN_SCHEMA', 'Codex user content carries no text');
  return { text: texts.join('\n'), imageOrder, skills };
}

function validateCodexContentPair(sourceContent, anchorContent) {
  const source = codexUserContent(sourceContent, false);
  const anchor = codexUserContent(anchorContent, true);
  if (JSON.stringify(source.imageOrder) !== JSON.stringify(anchor.imageOrder)
      || !sameUtf8(source.text, Buffer.from(anchor.text, 'utf8'))) {
    fail('MISMATCH', 'Codex source and anchor content differ');
  }
  return { text: source.text, skills: anchor.skills };
}

function codexSkillExpansion(record, boundaryId) {
  if (!isCodexUserRecord(record)) return null;
  const payload = record.value.payload;
  const metadata = payload.internal_chat_message_metadata_passthrough;
  if (!/^msg_[\w-]+$/.test(String(payload.id || ''))
      || metadata?.turn_id !== boundaryId
      || !Number.isFinite(metadata?.create_time) || metadata.create_time <= 0
      || JSON.stringify(metadata?.content_item_kinds) !== JSON.stringify(['skills.selected_skill_instructions'])) {
    return null;
  }
  const content = payload.content;
  if (!Array.isArray(content) || content.length !== 1
      || content[0]?.type !== 'input_text' || typeof content[0].text !== 'string') return null;
  const match = /^<skill>\n<name>([A-Za-z0-9][A-Za-z0-9._:-]*)<\/name>\n<path>([^<>\x00-\x1f]+)<\/path>\n[\s\S]+\n<\/skill>$/.exec(content[0].text);
  if (!match || !isAbsolute(match[2])) return null;
  return { name: match[1], path: match[2] };
}

// Codex expands each structured skill descriptor into a separate user-role
// record after the native UserMessage anchor. It has no UserMessage anchor of
// its own, so it cannot grant authority. We ignore it as a revocation only when
// name, absolute path, order and wrapper all match the attested descriptor.
function codexSkillInjectionIndexes(records, anchorIndex, skills, boundaryId, requireComplete = true) {
  const allowed = new Set();
  if (!skills.length) return allowed;
  let expected = 0;
  for (let index = anchorIndex + 1; index < records.length && expected < skills.length; index += 1) {
    const record = records[index];
    const payload = record?.value?.payload;
    if (record?.value?.type === 'event_msg' && payload?.type === 'item_completed'
        && payload?.item?.type === 'UserMessage') break;
    if (codexAssistantMessage(record)) break;
    if (!isCodexUserRecord(record)) continue;
    const expansion = codexSkillExpansion(record, boundaryId);
    if (!expansion) {
      if (record.value.payload?.id != null) break;
      continue;
    }
    const descriptor = skills[expected];
    if (expansion.name !== descriptor.name || expansion.path !== descriptor.path) {
      if (requireComplete) {
        fail('MISMATCH', 'Codex structured skill expansion differs from its UserMessage descriptor');
      }
      return new Set();
    }
    allowed.add(index);
    expected += 1;
  }
  if (expected !== skills.length) {
    if (requireComplete) fail('UNKNOWN_SCHEMA', 'Codex structured skill descriptor lacks its native expansion');
    return new Set();
  }
  return allowed;
}

function codexAllSkillInjectionIndexes(records, anchorLimit = records.length - 1, anchorStart = 0) {
  const allowed = new Set();
  for (let index = anchorStart; index <= anchorLimit; index += 1) {
    const payload = records[index]?.value?.payload;
    if (records[index]?.value?.type !== 'event_msg' || payload?.type !== 'item_completed'
        || payload?.item?.type !== 'UserMessage') continue;
    const { skills } = codexUserContent(payload.item.content, true);
    for (const allowedIndex of codexSkillInjectionIndexes(records, index, skills, payload.turn_id, false)) {
      allowed.add(allowedIndex);
    }
  }
  return allowed;
}

// A prompt submitted with a pasted image records an `image` part alongside the
// `text` part; the prompt bytes the hook sees are the text parts alone (the text
// part itself carries the "[Image #N]" marker). Non-text parts are therefore
// skipped — but only the ones we have actually observed. An unrecognized part type
// still fails closed, so a future content kind cannot be silently dropped from the
// bytes being compared.
const CLAUDE_SKIPPABLE_CONTENT_PARTS = ['image'];

function strictClaudeText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) fail('UNKNOWN_SCHEMA', 'Claude message content schema is unknown');
  const parts = [];
  for (const part of content) {
    if (part && typeof part.type === 'string' && CLAUDE_SKIPPABLE_CONTENT_PARTS.includes(part.type)) continue;
    if (!part || part.type !== 'text' || typeof part.text !== 'string') {
      fail('UNKNOWN_SCHEMA', 'Claude message content part schema is unknown');
    }
    parts.push(part.text);
  }
  if (!parts.length) fail('UNKNOWN_SCHEMA', 'Claude message content carries no text part');
  return parts.join('\n');
}

function sameUtf8(text, expected) {
  return Buffer.from(String(text), 'utf8').equals(expected);
}

function lengthPrefix(value) {
  const bytes = Buffer.from(String(value), 'utf8');
  return Buffer.concat([Buffer.from(`${bytes.length}:`, 'ascii'), bytes]);
}

function codexEventId(sessionId, sourceId, anchorId) {
  const hash = createHash('sha256');
  for (const value of ['luca-native-event:v1:codex', sessionId, sourceId, anchorId]) hash.update(lengthPrefix(value));
  return `codex:${hash.digest('hex')}`;
}

function validateCodexProvenance(records, candidate) {
  const metaRows = records.filter(record => record.value?.type === 'session_meta');
  if (metaRows.length !== 1) fail('SOURCE_AMBIGUOUS', 'Codex source must contain exactly one session_meta');
  if (metaRows[0].index !== 0) fail('UNKNOWN_SCHEMA', 'Codex session_meta must be the first published record');
  const meta = metaRows[0].value.payload || {};
  if (meta.id !== candidate.session_id || meta.session_id !== candidate.session_id) {
    fail('SESSION_MISMATCH', 'Codex session provenance mismatch');
  }
  if (meta.cwd !== candidate.cwd) fail('CWD_MISMATCH', 'Codex cwd provenance mismatch');
  if (meta.thread_source !== 'user' || meta.parent_thread_id || meta.forked_from_id) {
    fail('PROVENANCE_MISMATCH', 'Codex source is not the root native user thread');
  }
  return meta;
}

function prefixSha256(bytes, offset) {
  return createHash('sha256').update(bytes.subarray(0, offset)).digest('hex');
}

function cursorAt(source, records, bytes, recordIndex, byteOffset, harness) {
  return {
    schema_version: 1,
    harness,
    transcript_path: source.path,
    dev: source.stat.dev,
    ino: source.stat.ino,
    byte_offset: byteOffset,
    record_index: recordIndex,
    prefix_sha256: prefixSha256(bytes, byteOffset),
  };
}

function validateCursor(cursor, source, records, bytes, harness) {
  if (!cursor) return 0;
  if (cursor.schema_version !== 1 || cursor.harness !== harness
      || cursor.transcript_path !== source.path
      || cursor.dev !== source.stat.dev || cursor.ino !== source.stat.ino
      || !Number.isSafeInteger(cursor.byte_offset) || cursor.byte_offset < 0 || cursor.byte_offset > source.stat.size
      || !Number.isSafeInteger(cursor.record_index) || cursor.record_index < 0 || cursor.record_index > records.length
      || !/^[0-9a-f]{64}$/.test(String(cursor.prefix_sha256 || ''))) {
    fail('CURSOR_MISMATCH', 'native event cursor does not match the canonical source');
  }
  const expectedOffset = cursor.record_index === 0 ? 0 : records[cursor.record_index - 1]?.end;
  if (expectedOffset !== cursor.byte_offset
      || prefixSha256(bytes, cursor.byte_offset) !== cursor.prefix_sha256) {
    fail('CURSOR_MISMATCH', 'native event cursor is not on the attested source prefix');
  }
  return cursor.byte_offset;
}

function isCodexUserRecord(record) {
  const payload = record?.value?.payload;
  return record?.value?.type === 'response_item'
    && payload?.type === 'message' && payload?.role === 'user';
}

// Codex records injected turn context (AGENTS.md, plugin lists, environment
// preambles) as ordinary user messages: real `msg_*` id, same turn_id as the human
// prompt that follows. The one thing they never carry is a completed `UserMessage`
// item — that event is emitted only for what the person actually sent. The scan
// therefore skips a user record with no UserMessage anchor instead of comparing its
// bytes, which previously produced MISMATCH on the first turn of every session.
//
// This only skips; it never accepts. A record that does carry an anchor still has to
// match the candidate byte for byte, so a preamble cannot stand in for a prompt.
function codexRecordHasUserMessageAnchor(records, sourceIndex) {
  for (const distance of [1, 2]) {
    const next = records[sourceIndex + distance];
    if (!next) return false;
    if (isCodexUserRecord(next)) return false;
    const payload = next.value?.payload;
    if (next.value?.type === 'event_msg' && payload?.type === 'item_completed'
        && payload?.item?.type === 'UserMessage') return true;
  }
  return false;
}

function codexRecordIsUnanchoredContext(records, sourceIndex) {
  const record = records[sourceIndex];
  if (!isCodexUserRecord(record)) return false;
  const payload = record.value.payload;
  const boundary = payload.internal_chat_message_metadata_passthrough?.turn_id;
  if (!/^msg_[\w-]+$/.test(String(payload.id || '')) || typeof boundary !== 'string' || !boundary) return false;
  if (payload.turn_id != null && payload.turn_id !== boundary) return false;
  let sawTurnContext = false;
  // Bound by the next native user/anchor, not an event count: Codex can
  // insert settings and hook context before publishing the human source.
  for (let index = sourceIndex + 1; index < records.length; index += 1) {
    const next = records[index];
    const nextPayload = next.value?.payload;
    const nextBoundary = nextPayload?.turn_id
      ?? nextPayload?.internal_chat_message_metadata_passthrough?.turn_id;
    if ([nextPayload?.turn_id, nextPayload?.internal_chat_message_metadata_passthrough?.turn_id]
      .some(turn => turn != null && turn !== boundary)
        || (nextPayload?.thread_id != null
          && nextPayload.thread_id !== records[0]?.value?.payload?.id)) return false;
    if (isCodexUserRecord(next)) {
      return sawTurnContext
        && nextPayload.internal_chat_message_metadata_passthrough?.turn_id === boundary;
    }
    if (next.value?.type === 'turn_context' && nextBoundary === boundary) {
      sawTurnContext = true;
      continue;
    }
    // Only observed context/telemetry shapes may intervene. In particular,
    // never cross a completed UserMessage, assistant/tool work, or unknown event.
    if (next.value?.type === 'world_state') continue;
    if (next.value?.type === 'event_msg' && nextPayload?.type === 'token_count') continue;
    if (next.value?.type === 'event_msg' && nextPayload?.type === 'thread_settings_applied'
        && nextPayload.thread_id === records[0]?.value?.payload?.id) continue;
    if (next.value?.type === 'response_item' && nextPayload?.type === 'message'
        && nextPayload.role === 'developer' && nextBoundary === boundary) continue;
    return false;
  }
  return false;
}

function codexAnchor(records, sourceIndex, candidate, expected) {
  const first = records[sourceIndex + 1];
  if (!first) fail('BROKEN_LEG', 'Codex native source has no UserMessage anchor');
  if (isCodexUserRecord(first)) fail('INTERVENING_USER', 'another native user record intervenes before the anchor');
  const firstPayload = first.value?.payload;
  const firstIsAnchor = first.value?.type === 'event_msg' && firstPayload?.type === 'item_completed'
    && firstPayload?.item?.type === 'UserMessage';
  if (!firstIsAnchor && !(first.value?.type === 'turn_context' && firstPayload?.turn_id === candidate.boundary_id)) {
    fail('UNKNOWN_SCHEMA', 'Codex distance-2 middle record is not the attested safe shape');
  }
  const second = firstIsAnchor ? null : records[sourceIndex + 2];
  if (isCodexUserRecord(second)) fail('INTERVENING_USER', 'another native user record intervenes before the anchor');
  const secondPayload = second?.value?.payload;
  const secondIsAnchor = second?.value?.type === 'event_msg' && secondPayload?.type === 'item_completed'
    && secondPayload?.item?.type === 'UserMessage';
  if (!firstIsAnchor && !secondIsAnchor) {
    fail('BROKEN_LEG', 'Codex native source lacks a safe distance-1/2 UserMessage anchor');
  }
  const anchor = firstIsAnchor ? first : second;
  const anchorPayload = anchor.value.payload;
  if (anchorPayload.thread_id !== candidate.session_id || anchorPayload.turn_id !== candidate.boundary_id) {
    fail('MISMATCH', 'Codex UserMessage anchor provenance mismatch');
  }
  const pairedContent = validateCodexContentPair(records[sourceIndex].value.payload.content, anchorPayload.item.content);
  if (!sameUtf8(strictCodexText(anchorPayload.item.content, 'text'), expected)) {
    fail('MISMATCH', 'Codex source and anchor text differ');
  }
  const anchorId = String(anchorPayload.item.id || '');
  if (!anchorId) fail('BROKEN_LEG', 'Codex UserMessage anchor lacks native id');
  codexSkillInjectionIndexes(records, anchor.index, pairedContent.skills, candidate.boundary_id);
  return {
    record: anchor,
    anchorId,
    distance: firstIsAnchor ? 1 : 2,
  };
}

function codexAssistantMessage(record) {
  const payload = record?.value?.payload;
  if (record?.value?.type !== 'response_item'
      || payload?.type !== 'message' || payload?.role !== 'assistant') return null;
  const id = String(payload.id || '');
  if (!/^msg_[\w-]+$/.test(id)) fail('UNKNOWN_SCHEMA', 'Codex assistant witness id is invalid');
  return { id, text: strictCodexText(payload.content, 'output_text') };
}

function codexStopWitness(records, afterIndex, assistantText, afterWitnessId = '', allowedUserIndexes = new Set()) {
  if (typeof assistantText !== 'string' || !assistantText) {
    fail('STOP_WITNESS_MISSING', 'Stop attestation requires the native last assistant message');
  }
  const expected = Buffer.from(assistantText, 'utf8');
  let afterPriorWitness = !afterWitnessId;
  let matches = 0;
  let selected = '';
  for (let index = afterIndex + 1; index < records.length; index += 1) {
    const record = records[index];
    if (isCodexUserRecord(record) && !allowedUserIndexes.has(index)) {
      fail('INTERVENING_USER', 'a newer native user event exists before the Stop witness');
    }
    const assistant = codexAssistantMessage(record);
    if (!assistant) continue;
    if (sameUtf8(assistant.text, expected)) matches += 1;
    if (!afterPriorWitness) {
      if (assistant.id === afterWitnessId) afterPriorWitness = true;
      continue;
    }
    if (sameUtf8(assistant.text, expected)) selected = assistant.id;
  }
  if (!afterPriorWitness) fail('CURSOR_MISMATCH', 'prior Codex Stop witness is no longer visible');
  if (selected && matches > 1) fail('STOP_WITNESS_AMBIGUOUS', 'Stop text names multiple native assistant responses');
  if (selected) return selected;
  const stale = records.some((record, index) => {
    const assistant = codexAssistantMessage(record);
    return assistant && (index < afterIndex || assistant.id === afterWitnessId)
      && sameUtf8(assistant.text, expected);
  });
  fail('SOURCE_NOT_VISIBLE', 'native assistant response for this Stop is not yet visible',
    stale ? { stale_stop: true } : null);
}

function assertCodexStopUnambiguous(records, candidate, currentEventId, currentAnchorIndex, assistantText, priorEvents,
  allowedUserIndexes = new Set()) {
  const expected = Buffer.from(assistantText, 'utf8');
  // The ledger starts at adoption, not at native session creation. Earlier
  // responses still produce indistinguishable delayed Stop payloads.
  let nativeBoundary = '';
  for (let index = 0; index < currentAnchorIndex; index += 1) {
    const record = records[index];
    if (isCodexUserRecord(record) && !allowedUserIndexes.has(index)) {
      nativeBoundary = record.value.payload?.internal_chat_message_metadata_passthrough?.turn_id || '';
      continue;
    }
    if (nativeBoundary !== candidate.boundary_id) continue;
    const assistant = codexAssistantMessage(record);
    if (assistant && sameUtf8(assistant.text, expected)) {
      fail('STOP_WITNESS_AMBIGUOUS', 'Stop text also names a historical assistant response under this boundary');
    }
  }
  for (const prior of priorEvents) {
    if (!prior || prior.event_id === currentEventId || prior.boundary_id !== candidate.boundary_id) continue;
    if (prior.harness !== 'codex' || !prior.anchor_id
        || codexEventId(candidate.session_id, prior.native_id, prior.anchor_id) !== prior.event_id) {
      fail('CURSOR_MISMATCH', 'prior Codex event ledger entry is inconsistent');
    }
    const anchorIndex = records.findIndex(record => {
      const payload = record?.value?.payload;
      return record?.value?.type === 'event_msg' && payload?.type === 'item_completed'
        && payload?.thread_id === candidate.session_id
        && payload?.turn_id === prior.boundary_id
        && payload?.item?.type === 'UserMessage'
        && String(payload.item.id || '') === prior.anchor_id;
    });
    if (anchorIndex < 0 || anchorIndex >= currentAnchorIndex) {
      fail('CURSOR_MISMATCH', 'prior Codex event anchor is missing or out of order');
    }
    for (let index = anchorIndex + 1; index < currentAnchorIndex; index += 1) {
      const record = records[index];
      if (isCodexUserRecord(record) && !allowedUserIndexes.has(index)) break;
      const assistant = codexAssistantMessage(record);
      if (assistant && sameUtf8(assistant.text, expected)) {
        fail('STOP_WITNESS_AMBIGUOUS', 'Stop text also names an earlier assistant response under this boundary');
      }
    }
  }
}

function attestCodex(candidate, source, records, bytes, cursor, observation, assistantText,
  requireNoFollowingUser, priorEvents) {
  const meta = validateCodexProvenance(records, candidate);
  const expected = promptBytes(candidate);
  const cursorOffset = validateCursor(cursor, source, records, bytes, 'codex');
  let replayVisible = false;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!isCodexUserRecord(record)) continue;
    const payload = record.value.payload;
    const sourceId = String(payload.id || '');
    if (record.start >= cursorOffset && !/^msg_[\w-]+$/.test(sourceId)) {
      fail('UNKNOWN_SCHEMA', 'next Codex native user event id is invalid');
    }
    if (!/^msg_[\w-]+$/.test(sourceId)) continue;
    const boundary = payload?.internal_chat_message_metadata_passthrough?.turn_id;
    if (record.start < cursorOffset) {
      try {
        if (boundary === candidate.boundary_id && sameUtf8(strictCodexText(payload.content, 'input_text'), expected)) replayVisible = true;
      } catch { /* historical content cannot grant authority; replay text is diagnostic only */ }
      continue;
    }
    const sourceText = strictCodexText(payload.content, 'input_text');
    const matchesCandidate = boundary === candidate.boundary_id && sameUtf8(sourceText, expected);
    if (!matchesCandidate) {
      // Only a record that does NOT match the candidate may be dismissed as injected
      // turn context, and only when it lacks a completed UserMessage item. A record
      // that DOES match still goes through codexAnchor below, so a missing, over-
      // distance, or reordered anchor keeps failing closed exactly as before.
      if (!codexRecordHasUserMessageAnchor(records, index)) continue;
      fail('MISMATCH', 'next Codex native user event does not match the pending candidate',
        { next_native_turn_differs: true });
    }
    const anchor = codexAnchor(records, index, candidate, expected);
    const structuredSkillIndexes = codexAllSkillInjectionIndexes(records, anchor.record.index,
      cursor.record_index);
    const eventId = codexEventId(candidate.session_id, sourceId, anchor.anchorId);
    const stopWitnessId = observation === 'stop'
      ? codexStopWitness(records, anchor.record.index, assistantText, '', structuredSkillIndexes) : '';
    if (stopWitnessId) {
      assertCodexStopUnambiguous(records, candidate, eventId, anchor.record.index, assistantText, priorEvents,
        structuredSkillIndexes);
    }
    if (requireNoFollowingUser) {
      assertNoNewNativeUser(records, anchor.record.index + 1, 'codex', structuredSkillIndexes);
      if (observation === 'pre-tool') assertCodexTurnOpen(records, anchor.record.index + 1, candidate.boundary_id);
    }
    return {
      event_id: eventId,
      boundary_id: candidate.boundary_id,
      native_id: sourceId,
      anchor_id: anchor.anchorId,
      distance: anchor.distance,
      ...(stopWitnessId ? { stop_witness_id: stopWitnessId } : {}),
      cursor_after: cursorAt(source, records, bytes, anchor.record.index + 1, anchor.record.end, 'codex'),
      provenance: { originator: meta.originator || '', thread_source: meta.thread_source },
    };
  }
  if (replayVisible) fail('EVENT_REPLAY', 'matching native event is behind the durable cursor');
  fail('SOURCE_NOT_VISIBLE', 'candidate native event is not yet visible');
}

function claudeEventId(sessionId, nativeId) {
  const hash = createHash('sha256');
  for (const value of ['luca-native-event:v1:claude', sessionId, nativeId]) hash.update(lengthPrefix(value));
  return `claude:${hash.digest('hex')}`;
}

function isClaudeToolResult(row) {
  const content = row?.message?.content;
  return row?.type === 'user' && row?.message?.role === 'user'
    && Array.isArray(content) && content.length > 0
    && content.every(part => part?.type === 'tool_result');
}

// Provenance lives in `origin.kind` + `promptSource`. `isMeta` is written only on
// meta rows — Claude Code has never emitted `isMeta: false` (verified across
// 2.1.233…2.1.266), so requiring it literally classified every real human prompt as
// 'unknown' and hard-failed every attestation. Absent therefore means "not meta".
const CLAUDE_HUMAN_PROMPT_SOURCES = ['typed', 'queued', 'suggestion_accepted'];
// Non-human origins are allowlisted rather than inferred: an unrecognized origin stays
// 'unknown' so a future human-bearing kind fails closed instead of being silently
// skipped as an intervening user event.
const CLAUDE_NON_HUMAN_ORIGIN_KINDS = ['task-notification', 'peer', 'auto-continuation'];
const CLAUDE_ORIGINLESS_PROMPT_SOURCES = ['sdk'];

function claudeUserKind(record) {
  const row = record?.value;
  if (row?.type !== 'user' || row?.message?.role !== 'user') return 'other';
  if (isClaudeToolResult(row)) return 'tool-result';
  if (row.isMeta === true) return 'meta';
  if (row.isMeta !== undefined && row.isMeta !== false) return 'unknown';
  const origin = row.origin;
  if (origin !== undefined && origin !== null && typeof origin !== 'object') return 'unknown';
  const kind = origin?.kind;
  // A slash-command turn carries origin.kind 'human' with no promptSource. It stays a
  // human event so intervening-user detection still sees it; its recorded text is the
  // command expansion, so a candidate minted from it is rejected by validateClaudeUser
  // rather than attesting.
  if (kind === 'human') {
    return row.promptSource === undefined || row.promptSource === null
      || CLAUDE_HUMAN_PROMPT_SOURCES.includes(row.promptSource) ? 'human' : 'unknown';
  }
  if (typeof kind === 'string') return CLAUDE_NON_HUMAN_ORIGIN_KINDS.includes(kind) ? 'other' : 'unknown';
  if (row.promptSource === undefined || row.promptSource === null
      || CLAUDE_ORIGINLESS_PROMPT_SOURCES.includes(row.promptSource)) return 'other';
  return 'unknown';
}

function isClaudeUserRecord(record) {
  return claudeUserKind(record) === 'human';
}

function validateClaudeUser(row, candidate) {
  const hasCamel = Object.prototype.hasOwnProperty.call(row, 'sessionId');
  const hasSnake = Object.prototype.hasOwnProperty.call(row, 'session_id');
  if (!hasCamel && !hasSnake) fail('UNKNOWN_SCHEMA', 'Claude user event lacks native session provenance');
  if (hasCamel && hasSnake && row.sessionId !== row.session_id) {
    fail('UNKNOWN_SCHEMA', 'Claude user event carries conflicting session provenance');
  }
  const rowSession = String(hasCamel ? row.sessionId : row.session_id);
  if (rowSession !== candidate.session_id) fail('SESSION_MISMATCH', 'Claude session provenance mismatch');
  if (row.cwd !== candidate.cwd) fail('CWD_MISMATCH', 'Claude cwd provenance mismatch');
  if (typeof row.isSidechain !== 'boolean') fail('UNKNOWN_SCHEMA', 'Claude sidechain provenance is not boolean');
  // Mirrors claudeUserKind: `isMeta` absent means "not meta", and the accepted prompt
  // sources come from the shared constant so the two sites cannot drift apart. A
  // slash-command turn (origin.kind 'human', no promptSource) counts as a human event
  // when scanning, but is not an attestable prompt source — it is rejected here.
  if (row.isSidechain || row.userType !== 'external' || row.isMeta === true
      || row.origin?.kind !== 'human' || !CLAUDE_HUMAN_PROMPT_SOURCES.includes(row.promptSource)) {
    fail('PROVENANCE_MISMATCH', 'Claude source is not a root external user event');
  }
  const nativeId = String(row.uuid || '');
  if (!UUID_RE.test(nativeId)) fail('UNKNOWN_SCHEMA', 'Claude user event native uuid is invalid');
  return nativeId;
}

function claudeAssistantVisibleText(row) {
  if (row?.type !== 'assistant' || row?.message?.role !== 'assistant') return null;
  const content = row.message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) {
    fail('UNKNOWN_SCHEMA', 'Claude assistant witness content schema is unknown');
  }
  const text = [];
  for (const part of content) {
    if (!part || typeof part.type !== 'string') {
      fail('UNKNOWN_SCHEMA', 'Claude assistant witness part schema is unknown');
    }
    if (part.type === 'text') {
      if (typeof part.text !== 'string') fail('UNKNOWN_SCHEMA', 'Claude assistant text witness is malformed');
      text.push(part.text);
      continue;
    }
    if (['thinking', 'redacted_thinking', 'tool_use'].includes(part.type)) continue;
    fail('UNKNOWN_SCHEMA', `Claude assistant witness part type is unknown: ${part.type}`);
  }
  return text.length ? text.join('\n') : null;
}

function claudeStopWitness(records, afterIndex, assistantText, afterWitnessId = '') {
  if (typeof assistantText !== 'string' || !assistantText) {
    fail('STOP_WITNESS_MISSING', 'Stop attestation requires the native last assistant message');
  }
  const expected = Buffer.from(assistantText, 'utf8');
  let afterPriorWitness = !afterWitnessId;
  let matches = 0;
  let selected = '';
  for (let index = afterIndex + 1; index < records.length; index += 1) {
    const record = records[index];
    const userKind = claudeUserKind(record);
    if (userKind === 'human') fail('INTERVENING_USER', 'a newer Claude user event exists before the Stop witness');
    if (userKind === 'unknown') fail('UNKNOWN_SCHEMA', 'Claude user-like row lacks known native provenance');
    const row = record.value;
    if (row?.type !== 'assistant' || row?.message?.role !== 'assistant') continue;
    const witnessId = String(row.uuid || '');
    if (!UUID_RE.test(witnessId)) fail('UNKNOWN_SCHEMA', 'Claude assistant witness uuid is invalid');
    const visible = claudeAssistantVisibleText(row);
    if (visible != null && sameUtf8(visible, expected)) matches += 1;
    if (!afterPriorWitness) {
      if (witnessId === afterWitnessId) afterPriorWitness = true;
      continue;
    }
    if (visible != null && sameUtf8(visible, expected)) selected = witnessId;
  }
  if (!afterPriorWitness) fail('CURSOR_MISMATCH', 'prior Claude Stop witness is no longer visible');
  if (selected && matches > 1) fail('STOP_WITNESS_AMBIGUOUS', 'Stop text names multiple native assistant responses');
  if (selected) return selected;
  const stale = records.some((record, index) => {
    const text = claudeAssistantVisibleText(record.value);
    return text != null && (index < afterIndex || record.value?.uuid === afterWitnessId)
      && sameUtf8(text, expected);
  });
  fail('SOURCE_NOT_VISIBLE', 'Claude assistant response for this Stop is not yet visible',
    stale ? { stale_stop: true } : null);
}

function assertClaudeStopUnambiguous(records, candidate, currentEventId, currentIndex, assistantText, priorEvents) {
  const expected = Buffer.from(assistantText, 'utf8');
  for (let index = 0; index < currentIndex; index += 1) {
    const row = records[index].value;
    if (row?.type !== 'assistant' || row?.message?.role !== 'assistant') continue;
    const visible = claudeAssistantVisibleText(row);
    if (visible != null && sameUtf8(visible, expected)) {
      fail('STOP_WITNESS_AMBIGUOUS', 'Stop text also names a historical assistant response in this session');
    }
  }
  for (const prior of priorEvents) {
    if (!prior || prior.event_id === currentEventId || prior.boundary_id !== candidate.boundary_id) continue;
    if (prior.harness !== 'claude' || prior.anchor_id != null
        || claudeEventId(candidate.session_id, prior.native_id) !== prior.event_id) {
      fail('CURSOR_MISMATCH', 'prior Claude event ledger entry is inconsistent');
    }
    const priorIndex = records.findIndex(record => String(record.value?.uuid || '') === prior.native_id
      && (prior.synthetic_of ? claudeUserKind(record) !== 'human' : claudeUserKind(record) === 'human'));
    if (priorIndex < 0 || priorIndex >= currentIndex) {
      fail('CURSOR_MISMATCH', 'prior Claude event is missing or out of order');
    }
    for (let index = priorIndex + 1; index < currentIndex; index += 1) {
      const record = records[index];
      const userKind = claudeUserKind(record);
      if (userKind === 'human') break;
      if (userKind === 'unknown') fail('UNKNOWN_SCHEMA', 'Claude user-like row lacks known native provenance');
      const row = record.value;
      if (row?.type !== 'assistant' || row?.message?.role !== 'assistant') continue;
      if (!UUID_RE.test(String(row.uuid || ''))) fail('UNKNOWN_SCHEMA', 'Claude assistant witness uuid is invalid');
      const visible = claudeAssistantVisibleText(row);
      if (visible != null && sameUtf8(visible, expected)) {
        fail('STOP_WITNESS_AMBIGUOUS', 'Stop text also names an earlier assistant response in this session');
      }
    }
  }
}

function attestClaude(candidate, source, records, bytes, cursor, observation, assistantText,
  requireNoFollowingUser, priorEvents, parentEvent = null) {
  const expected = promptBytes(candidate);
  const cursorOffset = validateCursor(cursor, source, records, bytes, 'claude');
  let replayVisible = false;
  for (const record of records) {
    const kind = claudeUserKind(record);
    if (kind === 'unknown') {
      if (record.start >= cursorOffset) fail('UNKNOWN_SCHEMA', 'Claude user-like row lacks known native provenance');
      continue;
    }
    if (kind !== 'human') continue;
    const row = record.value;
    if (record.start < cursorOffset) {
      // The fence already authenticates these historical bytes. They need not
      // have the current cwd/schema and can never grant current authority.
      try { if (sameUtf8(strictClaudeText(row.message.content), expected)) replayVisible = true; }
      catch { /* unreadable history is not evidence for a replay diagnostic */ }
      continue;
    }
    // A slash-command turn is a human event that can never attest: it carries no promptSource,
    // its recorded text is the command expansion, and validateClaudeUser rejects its provenance.
    // Validating it here made it throw for every candidate queued after it, wedging the session
    // for good. It takes no part in candidate matching and grants nothing;
    // assertNoNewNativeUser still counts it as an intervening user event.
    if (row.promptSource === undefined || row.promptSource === null) continue;
    const nativeId = validateClaudeUser(row, candidate);
    const text = strictClaudeText(row.message.content);
    const matchesCandidate = sameUtf8(text, expected);
    if (!matchesCandidate) {
      fail('MISMATCH', 'next Claude native user event does not match the pending candidate',
        { next_native_turn_differs: true });
    }
    const eventId = claudeEventId(candidate.session_id, nativeId);
    const stopWitnessId = observation === 'stop'
      ? claudeStopWitness(records, record.index, assistantText) : '';
    if (stopWitnessId) {
      assertClaudeStopUnambiguous(records, candidate, eventId, record.index, assistantText, priorEvents);
    }
    if (requireNoFollowingUser) {
      assertNoNewNativeUser(records, record.index + 1, 'claude');
    }
    return {
      event_id: eventId,
      boundary_id: candidate.boundary_id,
      native_id: nativeId,
      anchor_id: null,
      distance: 0,
      ...(stopWitnessId ? { stop_witness_id: stopWitnessId } : {}),
      cursor_after: cursorAt(source, records, bytes, record.index + 1, record.end, 'claude'),
      provenance: { user_type: row.userType, sidechain: row.isSidechain },
    };
  }
  if (replayVisible) fail('EVENT_REPLAY', 'matching Claude event is behind the durable cursor');
  const continuation = claudeSyntheticContinuation({
    candidate, source, records, bytes, cursorOffset, observation, assistantText,
    requireNoFollowingUser, priorEvents, parentEvent,
  });
  if (continuation) return continuation;
  if (claudeSyntheticProven(records, cursorOffset, candidate)) {
    // Same code, same fail-closed outcome, nothing written: it only lets the caller tell "the
    // harness delivered a non-human prompt that may not inherit authority" from "the human prompt
    // has not been flushed yet", which look identical otherwise.
    fail('SOURCE_NOT_VISIBLE',
      'candidate was a hand-back or notification that cannot continue the previous user turn; project access resumes with the next user message',
      { synthetic_proven: true });
  }
  fail('SOURCE_NOT_VISIBLE', 'candidate Claude event is not yet visible');
}

const SYNTHETIC_CHAIN_LIMIT = 64;

// The candidate's prompt_id is assigned by the harness, so a transcript row carrying exactly that
// id proves which row the hook was told about. Empty ids never match, and an ambiguous id (more
// than one row) proves nothing.
function claudeSyntheticRow(records, cursorOffset, candidate) {
  const promptId = String(candidate.prompt_id || '');
  if (!promptId) return null;
  let found = null;
  let hits = 0;
  for (const record of records) {
    if (record.start < cursorOffset) continue;
    const row = record.value;
    if (row?.type !== 'user' || row?.message?.role !== 'user' || isClaudeToolResult(row)) continue;
    if (String(row.promptId || '') !== promptId) continue;
    hits += 1;
    found = record;
  }
  return hits === 1 ? found : (hits === 0 ? claudeQueuedNotificationRow(records, cursorOffset, candidate) : null);
}

// Claude Code 2.1.x records a mid-turn task notification as an `attachment` row (queued_command),
// not as a user row, so there is no promptId to match. The notification text is the only identity
// the row carries; it embeds a per-task id, and an ambiguous (non-unique) text proves nothing.
function claudeQueuedNotificationRow(records, cursorOffset, candidate) {
  let expected;
  try { expected = promptBytes(candidate); } catch { return null; }
  let found = null;
  let hits = 0;
  for (const record of records) {
    if (record.start < cursorOffset) continue;
    const row = record.value;
    if (row?.type !== 'attachment' || row.attachment?.type !== 'queued_command'
        || row.attachment.origin?.kind !== 'task-notification' || typeof row.attachment.prompt !== 'string') continue;
    if (!sameUtf8(row.attachment.prompt, expected)) continue;
    hits += 1;
    found = record;
  }
  return hits === 1 ? found : null;
}

function claudeRowOrigin(row) {
  return row?.type === 'attachment' ? row.attachment?.origin : row?.origin;
}

function claudeSyntheticProven(records, cursorOffset, candidate) {
  const record = claudeSyntheticRow(records, cursorOffset, candidate);
  return Boolean(record) && CLAUDE_NON_HUMAN_ORIGIN_KINDS.includes(claudeRowOrigin(record.value)?.kind);
}

function messageText(row) {
  if (row?.type === 'attachment' && typeof row.attachment?.prompt === 'string') return row.attachment.prompt;
  const content = row?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
  return '';
}

// A task id counts as "ours" only when this session's own assistant launched it earlier in this very
// transcript: an assistant tool_use of a task-starting tool, whose tool_result names the id as a
// whole token. Free text from Read/WebFetch/Bash output can never satisfy this, because the
// tool_result must answer a task-starting tool_use that the assistant itself issued.
// The launch may predate the user turn being continued: users routinely keep typing while a
// subagent or background task runs (8 of 9 real late reports in this repo's transcripts), and the
// authority inherited is that of the latest user turn, never one an old task could create.
const CLAUDE_TASK_TOOLS = ['Agent', 'Task', 'Bash'];

function claudeTaskLaunchedBefore(records, beforeIndex, taskId) {
  if (!/^[\w-]{8,64}$/.test(taskId)) return false;
  const token = new RegExp(`(?<![\\w-])${taskId}(?![\\w-])`);
  const launched = new Set();
  for (let index = 0; index < beforeIndex; index += 1) {
    const row = records[index].value;
    if (row?.type === 'assistant' && Array.isArray(row.message?.content)) {
      for (const part of row.message.content) {
        if (part?.type === 'tool_use' && CLAUDE_TASK_TOOLS.includes(part.name) && typeof part.id === 'string') {
          launched.add(part.id);
        }
      }
    } else if (isClaudeToolResult(row)) {
      for (const part of row.message.content) {
        if (part?.type === 'tool_result' && launched.has(part.tool_use_id)
            && token.test(JSON.stringify(part.content ?? ''))) return true;
      }
    }
  }
  return false;
}

// Only two harness-generated shapes may continue the previous user turn: the hand-back of a
// subagent this session started, and the completion notice of a task this session started.
// Cross-session messages from other processes carry neither marker and never qualify.
function claudeInheritableOrigin(records, record) {
  const origin = claudeRowOrigin(record.value);
  if (origin?.kind === 'peer' && origin.handback === true && typeof origin.senderTaskId === 'string') {
    return claudeTaskLaunchedBefore(records, record.index, origin.senderTaskId);
  }
  if (origin?.kind === 'task-notification') {
    const taskId = /<task-id>([\w-]{1,64})<\/task-id>/.exec(messageText(record.value))?.[1] || '';
    return taskId !== '' && claudeTaskLaunchedBefore(records, record.index, taskId);
  }
  return false;
}

function claudeSyntheticProvenance(row, candidate) {
  const session = String(row.sessionId !== undefined ? row.sessionId : row.session_id);
  if (session !== candidate.session_id || row.cwd !== candidate.cwd
      || row.isSidechain !== false || row.userType !== 'external'
      || !UUID_RE.test(String(row.uuid || ''))) {
    fail('PROVENANCE_MISMATCH', 'Claude synthetic source is not a root external event of this session');
  }
  return String(row.uuid);
}

// The human row this chain of synthetic continuations hangs from must still be the latest human
// row of the source: any newer human or unknown row ends the inheritance.
function claudeRootHumanRow(records, rootNativeId, beforeIndex, candidate, rootCwd, limitOffset = Infinity) {
  const index = records.findIndex(record => claudeUserKind(record) === 'human'
    && String(record.value?.uuid || '') === rootNativeId);
  if (index < 0 || index >= beforeIndex || records[index].end > limitOffset) return null;
  // The user turn was attested under the cwd recorded on its event; a later `cd` must not void it.
  validateClaudeUser(records[index].value, { ...candidate, cwd: rootCwd });
  for (let at = index + 1; at < beforeIndex; at += 1) {
    const kind = claudeUserKind(records[at]);
    if (kind === 'human') return null;
    if (kind === 'unknown') fail('UNKNOWN_SCHEMA', 'Claude user-like row lacks known native provenance');
  }
  return records[index];
}

function claudeSyntheticContinuation({
  candidate, source, records, bytes, cursorOffset, observation, assistantText,
  requireNoFollowingUser, priorEvents, parentEvent,
}) {
  if (!parentEvent || parentEvent.harness !== 'claude' || candidate.intent?.kind !== 'turn') return null;
  const record = claudeSyntheticRow(records, cursorOffset, candidate);
  if (!record) return null;
  const rootNativeId = String(parentEvent.synthetic_of || parentEvent.native_id || '');
  const root = claudeRootHumanRow(records, rootNativeId, record.index, candidate,
    String(parentEvent.cwd || candidate.cwd), cursorOffset);
  if (!root || !claudeInheritableOrigin(records, record)) return null;
  const nativeId = claudeSyntheticProvenance(record.value, candidate);
  const depth = (parentEvent.synthetic_of ? Number(parentEvent.synthetic_depth || 1) : 0) + 1;
  if (depth > SYNTHETIC_CHAIN_LIMIT) {
    fail('SYNTHETIC_CHAIN_LIMIT', 'too many consecutive non-human continuations; the next user message resumes project access');
  }
  const eventId = claudeEventId(candidate.session_id, nativeId);
  const stopWitnessId = observation === 'stop' ? claudeStopWitness(records, record.index, assistantText) : '';
  if (stopWitnessId) {
    assertClaudeStopUnambiguous(records, candidate, eventId, record.index, assistantText, priorEvents);
  }
  if (requireNoFollowingUser) assertNoNewNativeUser(records, record.index + 1, 'claude');
  return {
    event_id: eventId,
    boundary_id: candidate.boundary_id,
    native_id: nativeId,
    anchor_id: null,
    distance: 0,
    synthetic_of: rootNativeId,
    synthetic_depth: depth,
    ...(stopWitnessId ? { stop_witness_id: stopWitnessId } : {}),
    cursor_after: cursorAt(source, records, bytes, record.index + 1, record.end, 'claude'),
    provenance: { user_type: record.value.userType, sidechain: false },
  };
}


function validateCandidate(candidate) {
  if (!candidate || candidate.schema_version !== 1
      || !/^[\w-]{1,36}$/.test(String(candidate.session_id || ''))
      || !String(candidate.boundary_id || '') || String(candidate.boundary_id).length > 256
      || /[\u0000-\u001f\u007f]/.test(String(candidate.boundary_id))
      || !isAbsolute(String(candidate.cwd || ''))
      || !['codex', 'claude'].includes(candidate.harness)) {
    fail('CANDIDATE_SCHEMA', 'native event candidate schema is invalid');
  }
  if (candidate.harness === 'claude' && candidate.boundary_id !== candidate.session_id) {
    fail('CANDIDATE_SCHEMA', 'Claude boundary must be the native session boundary');
  }
  promptBytes(candidate);
}


function validateCurrentEventShape(event, sessionId) {
  const candidate = {
    session_id: String(sessionId || ''),
    boundary_id: String(event?.boundary_id || ''),
    cwd: String(event?.cwd || ''),
    harness: String(event?.harness || ''),
  };
  if (!/^[\w-]{1,36}$/.test(candidate.session_id)
      || !candidate.boundary_id || !isAbsolute(candidate.cwd)
      || !['codex', 'claude'].includes(candidate.harness)
      || !String(event?.event_id || '') || !String(event?.native_id || '')
      || (candidate.harness === 'codex' ? !String(event?.anchor_id || '') : event?.anchor_id != null)) {
    fail('CANDIDATE_SCHEMA', 'current native event shape is invalid');
  }
  if (candidate.harness === 'claude' && candidate.boundary_id !== candidate.session_id) {
    fail('CANDIDATE_SCHEMA', 'Claude current boundary must equal the native session boundary');
  }
  return candidate;
}

function validateCurrentCodexEvent(event, candidate, records, cursor) {
  validateCodexProvenance(records, candidate);
  const anchor = records[cursor.record_index - 1];
  const anchorPayload = anchor?.value?.payload;
  if (!anchor || anchor.end !== cursor.byte_offset
      || anchor.value?.type !== 'event_msg' || anchorPayload?.type !== 'item_completed'
      || anchorPayload?.item?.type !== 'UserMessage'
      || String(anchorPayload.item.id || '') !== event.anchor_id
      || anchorPayload.thread_id !== candidate.session_id
      || anchorPayload.turn_id !== candidate.boundary_id) {
    fail('CURSOR_MISMATCH', 'Codex cursor is not bound to the current UserMessage anchor');
  }
  let source = records[anchor.index - 1];
  let distance = 1;
  if (!isCodexUserRecord(source)) {
    const middle = source;
    const middlePayload = middle?.value?.payload;
    if (middle?.value?.type !== 'turn_context' || middlePayload?.turn_id !== candidate.boundary_id) {
      fail('UNKNOWN_SCHEMA', 'Codex current event distance-2 middle record is not the attested safe shape');
    }
    source = records[anchor.index - 2];
    distance = 2;
  }
  const sourcePayload = source?.value?.payload;
  if (!isCodexUserRecord(source) || !/^msg_[\w-]+$/.test(String(sourcePayload?.id || ''))
      || String(sourcePayload.id) !== event.native_id
      || sourcePayload?.internal_chat_message_metadata_passthrough?.turn_id !== candidate.boundary_id) {
    fail('CURSOR_MISMATCH', 'Codex cursor is not bound to the current native user source');
  }
  const pairedContent = validateCodexContentPair(sourcePayload.content, anchorPayload.item.content);
  const anchorText = strictCodexText(anchorPayload.item.content, 'text');
  if (!sameUtf8(pairedContent.text, Buffer.from(anchorText, 'utf8'))
      || codexEventId(candidate.session_id, event.native_id, event.anchor_id) !== event.event_id) {
    fail('MISMATCH', 'Codex current native event identity or source/anchor text is inconsistent');
  }
  codexSkillInjectionIndexes(records, anchor.index, pairedContent.skills, candidate.boundary_id);
  return {
    afterIndex: anchor.index,
    distance,
    prompt: pairedContent.text.toString('utf8'),
  };
}

function validateCurrentSyntheticClaudeEvent(event, candidate, records, cursor) {
  const record = records[cursor.record_index - 1];
  if (!record || record.end !== cursor.byte_offset || claudeUserKind(record) === 'human') {
    fail('CURSOR_MISMATCH', 'Claude cursor is not bound to the current synthetic continuation');
  }
  const root = claudeRootHumanRow(records, String(event.synthetic_of), record.index, candidate,
    String(event.cwd || candidate.cwd));
  if (!root) fail('CURSOR_MISMATCH', 'the user turn this continuation hangs from is no longer the latest');
  if (!claudeInheritableOrigin(records, record)) {
    fail('CURSOR_MISMATCH', 'Claude cursor is not bound to the current synthetic continuation');
  }
  const nativeId = claudeSyntheticProvenance(record.value, candidate);
  if (nativeId !== event.native_id || claudeEventId(candidate.session_id, nativeId) !== event.event_id) {
    fail('MISMATCH', 'Claude synthetic event identity is inconsistent');
  }
  return { afterIndex: record.index, distance: 0, prompt: messageText(record.value) };
}

function validateCurrentClaudeEvent(event, candidate, records, cursor) {
  if (event.synthetic_of) return validateCurrentSyntheticClaudeEvent(event, candidate, records, cursor);
  const record = records[cursor.record_index - 1];
  if (!record || record.end !== cursor.byte_offset || claudeUserKind(record) !== 'human') {
    fail('CURSOR_MISMATCH', 'Claude cursor is not bound to the current native human event');
  }
  const nativeId = validateClaudeUser(record.value, candidate);
  if (nativeId !== event.native_id || claudeEventId(candidate.session_id, nativeId) !== event.event_id) {
    fail('MISMATCH', 'Claude current native event identity is inconsistent');
  }
  return { afterIndex: record.index, distance: 0, prompt: strictClaudeText(record.value.message.content) };
}

function assertNoNewNativeUser(records, startIndex, harness, allowedUserIndexes = new Set()) {
  for (let index = startIndex; index < records.length; index += 1) {
    const record = records[index];
    if (harness === 'codex') {
      // Deliberately unfiltered: a newer user record revokes authority even when it
      // carries no UserMessage anchor yet. Reusing the scan's "injected context" skip
      // here would let an appended native prompt pass unseen — IDENTITY-STATE-007
      // covers exactly that, and it is the fail-open direction, so it stays strict.
      if (isCodexUserRecord(record) && !allowedUserIndexes.has(index)) {
        fail('INTERVENING_USER', 'a newer Codex native user event exists after the current authority cursor');
      }
      continue;
    }
    const kind = claudeUserKind(record);
    if (kind === 'human') {
      fail('INTERVENING_USER', 'a newer Claude native user event exists after the current authority cursor');
    }
    if (kind === 'unknown') {
      fail('UNKNOWN_SCHEMA', 'Claude user-like row lacks known native provenance');
    }
  }
}

function assertCodexTurnOpen(records, startIndex, boundary) {
  for (const record of records.slice(startIndex)) {
    const payload = record.value?.payload;
    if (record.value?.type === 'event_msg' && payload?.type === 'task_complete'
        && payload.turn_id === boundary) {
      fail('NATIVE_TURN_CLOSED', 'native Codex turn has already completed');
    }
  }
}

// Re-observe an already attested current event. This is intentionally distinct
// from candidate attestation: it proves the durable cursor still names that
// exact native event and that no unqueued native user has appeared behind it.
export function observeCurrentNativeEvent({
  event,
  sessionId,
  cursor,
  transcriptPath = '',
  codexHome = '',
  observation = 'pre-tool',
  assistantText = '',
  allowTestSourceRoot = false,
  priorEvents = [],
  requiredPrompt = null,
  hostSourceScope = null,
}) {
  if (!['pre-tool', 'stop'].includes(observation)) fail('CANDIDATE_SCHEMA', 'native observation is invalid');
  const candidate = validateCurrentEventShape(event, sessionId);
  const source = sourceFor(candidate, transcriptPath, codexHome, allowTestSourceRoot === true, hostSourceScope);
  const loaded = recordsFromFile(source);
  validateCursor(cursor, source, loaded.records, loaded.bytes, candidate.harness);
  const validated = candidate.harness === 'codex'
    ? validateCurrentCodexEvent(event, candidate, loaded.records, cursor)
    : validateCurrentClaudeEvent(event, candidate, loaded.records, cursor);
  if (requiredPrompt !== null && validated.prompt !== requiredPrompt) {
    fail('RELEASE_CONSENT_REQUIRED', 'active release requires the exact current native human release directive');
  }
  const allowedUserIndexes = candidate.harness === 'codex'
    ? codexAllSkillInjectionIndexes(loaded.records, validated.afterIndex, validated.afterIndex) : new Set();
  assertNoNewNativeUser(loaded.records, cursor.record_index, candidate.harness,
    allowedUserIndexes);
  if (observation === 'pre-tool' && candidate.harness === 'codex') {
    assertCodexTurnOpen(loaded.records, cursor.record_index, candidate.boundary_id);
  }
  const stopWitnessId = observation === 'stop'
    ? candidate.harness === 'codex'
      ? codexStopWitness(loaded.records, validated.afterIndex, assistantText, event.stop_witness_id || '',
        allowedUserIndexes)
      : claudeStopWitness(loaded.records, validated.afterIndex, assistantText, event.stop_witness_id || '')
    : '';
  if (stopWitnessId) {
    if (candidate.harness === 'codex') {
      assertCodexStopUnambiguous(loaded.records, candidate, event.event_id,
        validated.afterIndex, assistantText, priorEvents, allowedUserIndexes);
    } else {
      assertClaudeStopUnambiguous(loaded.records, candidate, event.event_id,
        validated.afterIndex, assistantText, priorEvents);
    }
  }
  return {
    event_id: event.event_id,
    boundary_id: event.boundary_id,
    native_id: event.native_id,
    anchor_id: event.anchor_id,
    distance: validated.distance,
    ...(stopWitnessId ? { stop_witness_id: stopWitnessId } : {}),
    cursor_after: cursor,
  };
}

export function attestNativeUserEvent({
  candidate,
  cursor = null,
  transcriptPath = '',
  codexHome = '',
  bootstrapFence = null,
  observation = 'pre-tool',
  assistantText = '',
  allowTestSourceRoot = false,
  requireNoFollowingUser = true,
  hostSourceScope = null,
  priorEvents = [],
  parentEvent = null,
}) {
  validateCandidate(candidate);
  if (!['pre-tool', 'stop'].includes(observation)) fail('CANDIDATE_SCHEMA', 'native observation is invalid');
  const source = sourceFor(candidate, transcriptPath, codexHome, allowTestSourceRoot === true, hostSourceScope);
  const loaded = recordsFromFile(source);
  // A tail selected by prompt equality cannot distinguish a new submission
  // from an unpublished retry of an older, identical native message.
  if (!cursor && !(bootstrapFence?.schema_version === 1
      && bootstrapFence.session_id === candidate.session_id
      && bootstrapFence.harness === candidate.harness && bootstrapFence.cwd === candidate.cwd
      && bootstrapFence.source_absent === true && bootstrapFence.cursor === null)) {
    fail('BOOTSTRAP_UNATTESTED', 'native event requires a pre-input SessionStart fence; resume or start a new session');
  }
  const effectiveCursor = cursor || cursorAt(source, loaded.records, loaded.bytes, 0, 0, candidate.harness);
  if (candidate.harness === 'codex') {
    return attestCodex(candidate, source, loaded.records, loaded.bytes, effectiveCursor, observation, assistantText,
      requireNoFollowingUser === true, priorEvents);
  }
  if (candidate.harness === 'claude') {
    return attestClaude(candidate, source, loaded.records, loaded.bytes, effectiveCursor, observation, assistantText,
      requireNoFollowingUser === true, priorEvents, parentEvent);
  }
  fail('UNKNOWN_SCHEMA', `unsupported native harness: ${candidate.harness}`);
}

// SessionStart establishes a read boundary, never an event identity. Existing
// history is excluded, while a proven absent source can later start at byte 0.
export function captureNativeEventFence({
  sessionId, harness, cwd, transcriptPath = '', codexHome = '', allowTestSourceRoot = false,
  recoveryCursor = undefined,
  hostSourceScope = null,
}) {
  const candidate = { session_id: String(sessionId || ''), harness, cwd };
  if (!/^[\w-]{1,36}$/.test(candidate.session_id) || !['codex', 'claude'].includes(harness)
      || !isAbsolute(String(cwd || ''))) fail('CANDIDATE_SCHEMA', 'native fence context is invalid');
  if (harness === 'claude') {
    if (!transcriptPath) fail('SOURCE_ROOT', 'Claude SessionStart must supply its transcript path');
    if (basename(transcriptPath) !== `${candidate.session_id}.jsonl`) fail('SESSION_MISMATCH', 'fence transcript filename mismatch');
    if (!allowTestSourceRoot) validateClaudeTranscriptLocation(resolve(transcriptPath), candidate);
  }
  const fence = { schema_version: 1, session_id: candidate.session_id, harness, cwd, source_absent: false, cursor: null };
  let source;
  try { source = sourceFor(candidate, transcriptPath, codexHome, allowTestSourceRoot === true, hostSourceScope); }
  catch (error) {
    if (error?.code !== 'SOURCE_NOT_VISIBLE') throw error;
    return { ...fence, source_absent: true };
  }
  const loaded = recordsFromFile(source);
  if (harness === 'codex') validateCodexProvenance(loaded.records, candidate);
  if (recoveryCursor !== undefined) {
    // Explicit recovery may exclude well-formed orphan history, not launder a
    // replaced source, changed authenticated prefix, or unknown native schema.
    const offset = recoveryCursor ? validateCursor(recoveryCursor, source, loaded.records, loaded.bytes, harness) : 0;
    const skillInjectionIndexes = harness === 'codex'
      ? codexAllSkillInjectionIndexes(loaded.records, loaded.records.length - 1,
        recoveryCursor ? Math.max(0, recoveryCursor.record_index - 1) : 0) : new Set();
    for (const record of loaded.records) {
      if (record.start < offset) continue;
      if (harness === 'claude') {
        const kind = claudeUserKind(record);
        if (kind === 'unknown') fail('UNKNOWN_SCHEMA', 'deactivate cannot fence unknown Claude provenance');
        if (kind === 'human' && record.value.promptSource != null) {
          validateClaudeUser(record.value, candidate);
          strictClaudeText(record.value.message.content);
        }
      } else if (isCodexUserRecord(record)) {
        if (skillInjectionIndexes.has(record.index)) continue;
        // Codex startup/context injection is emitted as a user-role record but
        // has no completed UserMessage anchor. It is not a human event and must
        // not be sent through the source/anchor provenance checks below.
        const payload = record.value.payload;
        if (!/^msg_[\w-]+$/.test(String(payload.id || ''))) fail('UNKNOWN_SCHEMA', 'deactivate cannot fence an invalid Codex user id');
        if (codexRecordIsUnanchoredContext(loaded.records, record.index)) continue;
        if (!codexRecordHasUserMessageAnchor(loaded.records, record.index)) {
          fail('UNKNOWN_SCHEMA', 'deactivate cannot fence a Codex user record without a UserMessage anchor');
        }
        const text = strictCodexText(payload.content, 'input_text');
        const boundary = payload.internal_chat_message_metadata_passthrough?.turn_id;
        if (typeof boundary !== 'string' || !boundary) fail('UNKNOWN_SCHEMA', 'deactivate cannot fence an invalid Codex boundary');
        codexAnchor(loaded.records, record.index, {
          ...candidate, boundary_id: boundary,
        }, Buffer.from(text, 'utf8'));
      }
    }
  }
  return { ...fence, cursor: cursorAt(source, loaded.records, loaded.bytes,
    loaded.records.length, loaded.bytes.length, harness) };
}
