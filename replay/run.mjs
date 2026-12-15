// Usage: MAA_PYTHON=... node replay/run.mjs <private folder> [--check | --sample | --core] [--adaptive] [--lab <report>]
import {execFileSync} from 'node:child_process';
import {readFileSync, realpathSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {summariseLab} from './lab.mjs';
import {analyse} from './track.mjs';
import {shadow} from './shadow.mjs';
import {report} from './report.mjs';
import {verifyTutorial, studySampling} from './check.mjs';

const {positionals, values} = parseArgs({allowPositionals:true,
  options:{core:{type:'boolean'}, adaptive:{type:'boolean'}, sample:{type:'boolean'}, check:{type:'boolean'}, lab:{type:'string'}}});
if ([values.core,values.sample,values.check].filter(Boolean).length>1) throw Error('Original annotations do not cover a new sample');
if (positionals.length !== 1) throw Error('Expected a private recording directory');
const folder = realpathSync(positionals[0]);
if (!statSync(folder).isDirectory() || statSync(folder).mode & 0o077) {
  throw Error('Use a private recording directory (0700)');
}
const start = performance.now();
const mode = values.adaptive ? 'adaptive' : values.check ? 'study' : 'full';
const args = ['-B','-m','replay.scan',folder, ...(values.sample ? ['sample'] : values.core ? ['pilot','kitchen','guide1','merge1'] : []), '--mode',mode];
const raw = execFileSync(process.env.MAA_PYTHON || 'python3', args, {
  cwd: fileURLToPath(new URL('../',import.meta.url)), encoding:'utf8',
  timeout:120000, maxBuffer:8*1024*1024, killSignal:'SIGKILL',
});
const clipsIn = JSON.parse(raw);
const data = analyse(clipsIn);
data.mode = mode;
data.elapsedMs = Math.round(performance.now() - start);
if (values.check) data.review = verifyTutorial(data);
data.shadow = shadow(data);
if (mode === 'study') data.sampling = studySampling(clipsIn.find(c => c.id === 'merge1'));
if (values.lab) {
  const file = statSync(values.lab);
  if (!file.isFile() || file.size > 8*1024*1024) throw Error('Expected a local play-cli report');
  data.lab = summariseLab(JSON.parse(readFileSync(values.lab, 'utf8')));
}
const options = {flag:'wx', mode:0o600};
const name = 'replay-' + Date.now();
writeFileSync(join(folder, name + '.json'), JSON.stringify(data) + '\n', options);
writeFileSync(join(folder, name + '.html'), report(data), options);
const {clips, shadow: simulation, ...stats} = data;
console.log(JSON.stringify({name, ...stats, shadow:simulation.stats, clips: clips.map(({id, frames, events}) =>
  ({id, frames:frames.length, events}))}, null, 2));
