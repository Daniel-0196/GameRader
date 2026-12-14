// Offline transport test. Run the same decoder and tracker at original playback speed.
import {spawn} from 'node:child_process';
import {realpathSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {supervise} from './stream.mjs';

const folder = realpathSync(process.argv[2]);
const id = process.argv[3];
if (!['guide1','merge1','guide2','sample'].includes(id)) throw Error('Select a recorded guide');
const path = join(folder,id+'.mp4');
if (!statSync(path).isFile()) throw Error('Expected MP4');
const data = await supervise({
  python:process.env.MAA_PYTHON || 'python3', folder,
  active:()=>true, guard:async()=>true,
  source:()=>spawn('ffmpeg', ['-nostdin','-v','error','-re','-protocol_whitelist','file',
    '-i',path,'-map','0:v:0','-c:v','copy','-bsf:v','h264_mp4toannexb','-f','h264','pipe:1'],
    {stdio:['ignore','pipe','pipe']}),
});
console.log(JSON.stringify({...data,source:'paced-recording',id}));
