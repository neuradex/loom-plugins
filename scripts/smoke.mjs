// Exercise an installed, standalone bundle without repository dependencies or credentials.
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, symlink, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const sourcePlugin = resolve(process.argv[2] ?? 'plugins/loom-memory');
const home = await mkdtemp(join(tmpdir(), 'loom-installed-smoke-'));
const codexHome = join(home, 'profile with spaces');
const manifest = JSON.parse(await readFile(join(sourcePlugin,'.codex-plugin/plugin.json'),'utf8'));
const plugin = join(codexHome, 'plugins/cache/loom-plugins/loom-memory', manifest.version);
const probes = join(home, 'probes');
const requests = [];
const service = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  requests.push({path:req.url, body, auth:req.headers.authorization, graph:req.headers['x-loom-graph']});
  const reply = data => res.end(JSON.stringify(data));
  res.setHeader('content-type','application/json');
  if (req.url === '/retrieve/sessions') {
    if (body.query === 'DENIED_CANARY') {
      res.statusCode = 403;
      return reply({error:'TITLE_CANARY', detail:'BODY_CANARY'});
    }
    return reply({sessions:[{
      session_id:'meeting:fixture', kind:'meeting', title:'TITLE_CANARY', participants:['NAME_CANARY'],
      topics:[{ref:'tp:1', title:'Planning'}], readable:true, started_at:'2026-01-01T00:00:00Z', extra:'EXTRA_CANARY',
    }], next_cursor:null, extra:'EXTRA_CANARY'});
  }
  if (req.url === '/retrieve/session') return reply({
    session_id:'meeting:fixture', next_cursor:body.cursor ? null : 'next',
    episodes:[{ref:body.cursor ? 'ep:2' : 'ep:1', ts:'2026-01-01T00:00:00Z',
      actor_type:'user', content:body.cursor ? 'Second' : 'First', truncated:false}],
  });
  if (req.url === '/retrieve/topic-sources') return reply({ref:body.ref, sessions:[{session_id:'meeting:fixture', first_ref:'ep:1'}]});
  if (req.url === '/retrieve/query' && body.text === 'sources') return reply({vector_search:'partial',
    results:[{ref:'kn:1', actor_type:'assistant', evidence_at:'2026-01-01T00:00:00Z'}, {ref:'kn:2'}, {ref:'kn:3', evidence_at:null}]});
  if (req.url === '/retrieve/read' && body.refs[0] === 'kn:1') return reply({results:[{ref:'kn:1', evidence_refs:['ep:1'], evidence_more:true}]});
  if (req.url === '/retrieve/query') return reply({results:[{ref:'ep:1', type:'episode', extra:'EXTRA_CANARY', evidence_at:'2026-01-01T00:00:00Z'}]});
  if (req.url === '/retrieve/read') return reply({results:[{ref:'ep:1', content:'BODY_CANARY'}]});
  res.statusCode = 404;
  return reply({});
});
try {
  await new Promise((resolve,reject) => service.once('error',reject).listen(0,'127.0.0.1',resolve));
  await writeFile(join(home,'.loom.yml'),'graph: acme/smoke\n');
  await cp(sourcePlugin, plugin, {recursive:true});
  await writeFile(join(codexHome, 'config.toml'), '');
  await writeFile(join(home, 'config.json'), JSON.stringify({token:'synthetic-smoke-token',url:`http://127.0.0.1:${service.address().port}`,capture:false,recall:false}), {mode:0o600});
  // Both launches use the same installation. Only the manifest launch may probe.
  await writeFile(probes, '');
  await writeFile(join(home, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(probes)}, process.argv[2] + '\\n');
if (process.env.CODEX_HOME !== ${JSON.stringify(codexHome)}) process.exit(1);
const hooks = ['sessionStart','userPromptSubmit','stop','sessionEnd','preToolUse','postToolUse','preCompact','subagentStop']
  .map(eventName => ({
    eventName, source: 'plugin', pluginId: 'loom-memory@loom-plugins', enabled: true,
    handlerType: 'command', trustStatus: 'untrusted', sourcePath: ${JSON.stringify(join(plugin,'hooks/hooks.json'))}
  }));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method} = JSON.parse(line);
  if (method === 'initialize') console.log(JSON.stringify({id, result:{}}));
  if (method === 'hooks/list') {
    const answer = () => console.log(JSON.stringify({id, result:{data:[{hooks, errors:[]}]}}));
    if (fs.existsSync('hold')) {
      fs.writeFileSync('waiting', '');
      const blocked = JSON.parse(fs.readFileSync('hold', 'utf8'));
      for (const row of hooks) if (!blocked.includes(row.eventName)) row.trustStatus = 'trusted';
      const timer = setInterval(() => {
        if (!fs.existsSync('hold')) { clearInterval(timer); answer(); }
      }, 10);
    } else answer();
  }
});
`, {mode:0o700});
  await exercise({command:'node', args:['dist/cli.js','mcp'], cwd:'.'}, false);
  assert.equal(await readFile(probes,'utf8'), '', 'plain mcp must not run Codex');
  await exercise(manifest.mcpServers['loom-memory'], true);
  assert.equal(await readFile(probes,'utf8'), 'app-server\n'.repeat(5));
  console.log('Installed bundle: plain and Codex MCP initialization, hook approval, seventeen tools, memory_status, session paging and dated search passed without node_modules or external services.');
} finally {
  service.close();
  await rm(home,{recursive:true,force:true});
}

async function exercise(config, codex) {
  const child = spawn(config.command === 'node' ? process.execPath : config.command, config.args, {
    cwd:config.cwd ? resolve(plugin,config.cwd) : home, env:{TZ:'Asia/Tokyo',HOME:home,PATH:home,LOOM_MEMORY_HOME:home}, stdio:['pipe','pipe','pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const pending = new Map();
  const lines = createInterface({input:child.stdout});
  lines.on('line',line=>{
    try {const message=JSON.parse(line);const p=pending.get(message.id);if(p){pending.delete(message.id);p.resolve(message);}} catch {}
  });
  const call = async (id,method,params) => {
    const promise = new Promise((resolve,reject)=>pending.set(id,{resolve,reject}));
    const timer=setTimeout(()=>pending.get(id)?.reject(new Error(`Timed out: ${method}`)),10000);
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    try {const response=await promise;assert(!response.error,JSON.stringify(response.error));return response.result;}
    finally {clearTimeout(timer);pending.delete(id);}
  };
  try {
    await checkTools(call, child, codex);
    assert.doesNotMatch(stderr,/CANARY|synthetic-smoke-token/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(done => child.once('exit',done));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'),2000);
      await exited;
      clearTimeout(timer);
    }
  }
}

async function checkTools(call, child, codex) {
  const init=await call(1,'initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'distribution-smoke',version:'1'}});
  // The shipped bundle must report the version in the manifest; a stale dist/ fails here.
  const {version}=JSON.parse(await readFile(join(plugin,'.claude-plugin/plugin.json'),'utf8'));
  assert.deepEqual(init.serverInfo,{name:'loom-memory',version},'dist/cli.js reports a different version than .claude-plugin/plugin.json');
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const tools=await call(2,'tools/list',{});
  assert.deepEqual(tools.tools.map(x=>x.name).sort(),['complete_connection','create_graph','inquiry_close','inquiry_list','inquiry_open','list_graph_organizations','list_graphs','list_sessions','memory_read','memory_search','memory_status','prepare_bug_report','read_session','remember','report_memory_use','submit_bug_report','switch_graph']);
  const result=await call(3,'tools/call',{name:'memory_status',arguments:{}});
  assert(!result.isError, JSON.stringify(result));
  assert(!JSON.stringify(result).includes('synthetic-smoke-token'));
  assert.match(init.instructions, /list_sessions.*read_session.*memory_search.*memory_read/);
  const status = JSON.parse(result.content[0].text);
  assert.equal(status.queue.events, 0);
  const message = 'Loom session saving and automatic memory recall are off because Codex needs hook approval.';
  if (!codex) {
    assert.doesNotMatch(init.instructions, /First reply only|hook approval|Review hooks/);
    assert(!Object.hasOwn(status, 'codex_hook_approval_at_start'));
    return;
  }
  const notice = status.codex_hook_approval_at_start;
  const steps = 'Restart Codex CLI (same profile), choose Review hooks at startup, approve Loom. Start a new chat.';
  const startupLine = init.instructions.split('\n')[0];
  assert.match(startupLine, /^Loom search\. First reply only.*hook approval/);
  assert(startupLine.endsWith(steps + '”'));
  assert(('- mcp__loom_memory: ' + startupLine).length <= 250);
  assert.equal(result.content.length, 1);
  assert.match(notice, /If not already told in this conversation/);
  assert(notice.includes(message));
  assert(notice.endsWith(steps + '”'));
  let id = 3;
  const tool = async (name, args, failed = false) => {
    const answer = await call(++id, 'tools/call', {name, arguments:{cwd:home, ...args}});
    assert.equal(Boolean(answer.isError), failed, name);
    assert.deepEqual(answer.content.slice(1), [{type:'text', text:notice}], name);
    return JSON.parse(answer.content[0].text);
  };
  const dates = {since:'2026-01-01', until:'2026-01-01'};
  const scope = {since:1767193200, until:1767279599};
  const page = await tool('list_sessions',{kind:'meeting', query:'NAME_CANARY', ...dates});
  assert.equal(page.period.timezone, 'Asia/Tokyo');
  assert.equal(page.sessions[0].title,'TITLE_CANARY');
  assert.deepEqual(page.sessions[0].participants,['NAME_CANARY']);
  assert(!JSON.stringify(page).includes('EXTRA_CANARY'));
  assert.deepEqual(requests.at(-1), {path:'/retrieve/sessions', auth:'Bearer synthetic-smoke-token', graph:'acme/smoke',
    body:{kinds:['meeting'], query:'NAME_CANARY', limit:20, ...scope}});
  const first = await tool('read_session',{session_id:page.sessions[0].session_id});
  assert.match(first.transcript,/First/);
  const last = await tool('read_session',{session_id:first.session_id, cursor:first.next_cursor});
  assert.match(last.transcript,/Second/);
  assert.equal(last.next_cursor,null);
  const hits = await tool('memory_search',{query:'plan', types:['episode'], ...dates});
  assert.deepEqual(requests.at(-1).body,{text:'plan', limit:10, types:['episode'], query_time_scope:scope});
  assert(!JSON.stringify(hits).includes('EXTRA_CANARY'));
  assert.equal(hits.results[0].evidence_at,'2026-01-01T09:00:00+09:00');
  const evidence = await tool('memory_read',{refs:[hits.results[0].ref]});
  assert.equal(evidence.results[0].content,'BODY_CANARY');
  const matches = await tool('memory_search',{query:'sources'});
  assert.equal(matches.vector_search,'partial');
  assert.match(matches.note,/only some result types/);
  assert.deepEqual(matches.results,[{ref:'kn:1', actor_type:'assistant', evidence_at:'2026-01-01T00:00:00Z'}, {ref:'kn:2'}, {ref:'kn:3', evidence_at:null}]);
  const knowledge = (await tool('memory_read',{refs:['kn:1']})).results[0];
  assert.equal(knowledge.evidence_more,true);
  assert.deepEqual(knowledge.evidence_refs,['ep:1']);
  const sources = await tool('read_session',{ref:knowledge.ref});
  assert.equal(sources.knowledge.id,knowledge.ref);
  assert.equal(requests.at(-1).path,'/retrieve/topic-sources');
  assert.match((await tool('read_session',{ref:sources.sessions[0].first_ref})).transcript,/First/);
  const chile = {timezone:'America/Santiago', since:'2026-09-06', until:'2026-09-06'};
  await tool('list_sessions',{kind:'meeting', ...chile});
  assert.deepEqual(requests.at(-1).body,{kinds:['meeting'], limit:20, since:1788667200, until:1788749999});
  await tool('memory_search',{query:'plan', ...chile, since:'2026-09-05T23:59:59.99', until:'2026-09-05'});
  assert.deepEqual(requests.at(-1).body.query_time_scope,{since:1788667199, until:1788667199});
  const before = requests.length;
  const reversed = await tool('memory_search',{query:'plan', since:'2026-01-01T00:00:00.900Z', until:'2026-01-01T00:00:00.100Z'},true);
  assert.match(reversed.error,/is later than until/);
  const missing = await tool('list_sessions',{kind:'meeting', ...chile, since:'2026-09-06T00:30'},true);
  assert.match(missing.error,/clock change/);
  assert.equal(requests.length,before);
  const denied = await tool('list_sessions',{kind:'meeting', query:'DENIED_CANARY'},true);
  assert.match(denied.error,/403/);
  assert.doesNotMatch(JSON.stringify(denied),/CANARY|synthetic-smoke-token/);

  // Keep the same supervisor alive through a concurrent hook burst. The probe
  // cannot answer until the hooks have returned and the test releases it.
  const hold = join(codexHome, 'hold');
  await writeFile(hold, JSON.stringify(['stop']));
  const hook = (event = 'UserPromptSubmit', root = plugin, grok = false, declaredRoot = root === plugin ? root : undefined) => new Promise((done, reject) => {
    const proc = spawn(process.execPath, [join(root,'dist/cli.js'),'hook'], {
      cwd: home, env: { HOME:home, PATH:home, LOOM_MEMORY_HOME:home, CLAUDE_PLUGIN_ROOT:root,
        ...(declaredRoot ? {PLUGIN_ROOT:declaredRoot} : {}) }, timeout:5000,
    });
    let output = '';
    proc.stdout.on('data', chunk => { output += chunk; });
    proc.on('error', reject);
    proc.on('close', code => code === 0 ? done(output) : reject(new Error('Hook failed')));
    proc.stdin.end(JSON.stringify({hook_event_name:event, session_id:'synthetic', cwd:home,
      ...(grok ? {hookEventName:'session_start', sessionId:'synthetic'} : {})}));
  });
  const current = async () => {
    const answer = await call(++id,'tools/call',{name:'memory_status',arguments:{}});
    return JSON.parse(answer.content[0].text).codex_hook_approval_at_start;
  };
  const outputs = await Promise.all([hook(), hook(), hook()]);
  assert.equal(outputs.filter(text => text.includes('outdated')).length, 1);
  const pending = JSON.parse(await hook('SessionStart')).hookSpecificOutput.additionalContext;
  assert.match(pending, /memory_status[\s\S]*outdated/);
  assert.doesNotMatch(pending, /Loom skips saving/);
  assert.equal(await current(), 'unknown');
  const release = async () => {
    const waiting = join(codexHome, 'waiting');
    for (let i = 0; i < 100 && !(await readFile(waiting).catch(() => false)); i++) await delay(20);
    await rm(waiting);
    await rm(hold);
    for (let i = 0; i < 100; i++) {
      const state = await current();
      if (state !== 'unknown') return state;
      await delay(30);
    }
    assert.fail('The detached check did not finish');
  };
  const state = await release();
  assert.match(state, /skips saving at Stop pending/);
  assert.doesNotMatch(state, /Auto-recall/);
  assert.doesNotMatch(await hook(), /outdated/);
  const file = join(home, 'codex-approval-v1.sqlite');
  const claude = join(home, '.claude/plugins/cache/loom-plugins/loom-memory', manifest.version);
  await cp(join(plugin, 'dist'), join(claude, 'dist'), {recursive:true});
  const otherClients = () => Promise.all([hook('SessionStart', claude), hook('SessionStart', claude, true)]);
  const otherOutput = await otherClients();
  for (const text of otherOutput) assert.doesNotMatch(text, /outdated|If not already told/);
  const update = sql => {
    const db = new DatabaseSync(file);
    try { db.exec('UPDATE observations SET ' + sql); } finally { db.close(); }
  };
  // Keep this supervisor open even before Stop or a new MCP can correct a
  // cached partial notice. Gate each reply to check both sides of the race.
  const refresh = async blocked => {
    await writeFile(hold, JSON.stringify(blocked));
    const starts = await Promise.all([hook('SessionStart'), hook('SessionStart')]);
    for (const text of starts) {
      assert.match(text, /The Loom hook approval notice at startup is outdated\. Do not relay that startup notice\./);
      assert.doesNotMatch(text, /Loom skips saving/);
    }
    assert.equal(await current(), 'unknown');
    const search = () => call(++id,'tools/call',{name:'memory_search',arguments:{query:'plan', ...chile, since:'2026-09-06T00:30'}});
    assert.equal((await search()).content.length, 1);
    const latest = await release();
    const error = await search();
    assert(error.isError);
    assert.deepEqual(error.content.slice(1), blocked.length ? [{type:'text', text:latest}] : []);
    return latest;
  };
  assert.equal(await refresh([]), 'approved');
  const six = ['PostToolUse','PreCompact','PreToolUse','SessionEnd','Stop','SubagentStop'];
  update(`state='untrusted', blocked='${JSON.stringify(six)}'`);
  const unchanged = await refresh(six.map(name => name[0].toLowerCase() + name.slice(1)));
  assert(unchanged.includes('skips saving at ' + six.join(', ')));
  assert.doesNotMatch(unchanged, /Auto-recall/);
  assert.equal(await refresh([]), 'approved');
  assert.equal(await current(), 'approved');
  const correction = 'The Loom hook approval notice at startup is outdated. Do not relay that startup notice.';
  const sessionStart = async (root = plugin) => {
    const text = await hook('SessionStart', root, false, root);
    const context = JSON.parse(text).hookSpecificOutput.additionalContext;
    assert.match(context, /memory_status/);
    assert.equal(context.split(correction).length, 2);
    assert(context.endsWith('\n' + correction));
    assert.doesNotMatch(text, /If not already told/);
    return text;
  };
  const approved = await sessionStart();
  const linkedHome = join(home, 'linked home');
  const profile = join(home, 'linked plugins');
  await mkdir(profile);
  await symlink(codexHome, linkedHome, 'junction');
  await symlink(join(codexHome, 'plugins'), join(profile, 'plugins'), 'junction');
  for (const base of [linkedHome, profile]) {
    await sessionStart(join(base, 'plugins/cache/loom-plugins/loom-memory', manifest.version));
  }
  const broken = join(home, 'broken');
  await symlink(join(home, 'missing'), broken, 'dir');
  for (const declared of [null, broken, claude]) {
    const text = await hook('SessionStart', plugin, false, declared);
    assert.match(text, /memory_status/);
    assert.doesNotMatch(text, /outdated/);
  }
  assert.doesNotMatch(await hook('SessionStart', plugin, true), /outdated/);
  const writer = new DatabaseSync(file);
  try {
    writer.exec('BEGIN EXCLUSIVE');
    assert.equal(await sessionStart(), approved);
  } finally { writer.close(); }
  assert.deepEqual(await otherClients(), otherOutput);
  update("version='future'");
  assert.equal(await sessionStart(), approved);
  await rm(file);
  assert.equal(await sessionStart(), approved);
  assert.deepEqual(await otherClients(), otherOutput);
  assert.equal(await current(), 'unknown');
  const failure = await call(++id,'tools/call',{name:'memory_search',arguments:{query:'plan', ...chile, since:'2026-09-06T00:30'}});
  assert(failure.isError);
  assert.equal(failure.content.length, 1);
}
