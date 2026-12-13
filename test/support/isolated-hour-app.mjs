/** Separate production runtime for this bounded observation. No fixture login in IPC. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../../src/server.mjs';
import { openVerificationOwnerChannel } from '../../tools/verification-channel.mjs';
import { adoptFixtureRootProof, assertFixtureDatabasePath } from './fixture-paths.mjs';

const channel = openVerificationOwnerChannel();
let app, closing, requests = 0;
const deadline = setTimeout(() => { void shutdown(1); }, 3750000);
const rss = () => Number(readFileSync('/proc/self/status', 'utf8').match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1]) * 1024;
function send(value) { return new Promise((done, reject) => channel.send(value, error => error ? reject(error) : done())); }
async function shutdown(code, id) {
    if (closing) return closing;
    closing = (async () => {
        clearTimeout(deadline); process.exitCode = code;
        try { if (app) await app.close(); app = undefined; if (id !== undefined) await send({id,value:{closed:true}}); }
        catch { process.exitCode = 1; }
        finally { channel.disconnect(); }
    })();
    return closing;
}
process.once('SIGTERM', () => { void shutdown(1); });
channel.onFailure(() => { void shutdown(1); });
channel.onDisconnect(() => { if (!closing) void shutdown(1); });
channel.onMessage(message => { void (async () => {
    try {
        assert.ok(message && Number.isSafeInteger(message.id) && message.id>0 && typeof message.kind==='string');
        if(message.kind==='close') { await shutdown(0,message.id); return; }
        assert.equal(Boolean(closing),false);
        let value;
        if(message.kind==='open') {
            assert.equal(app,undefined); adoptFixtureRootProof(message.proof);
            const dbPath=assertFixtureDatabasePath(message.dbPath); app=createApp({dbPath,singleUser:true});
            app.server.on('request',()=>{++requests;});
            await new Promise((done,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',done);});
            value={pid:process.pid,port:app.server.address().port};
        } else {
            assert.ok(app);
            if(message.kind==='memory') { const memory=process.memoryUsage();value={pid:process.pid,at:new Date().toISOString(),rssBytes:rss(),runtimeRssBytes:memory.rss,heapUsedBytes:memory.heapUsed,heapTotalBytes:memory.heapTotal,externalBytes:memory.external,requests};assert.ok(Number.isFinite(value.rssBytes)&&value.rssBytes>0); }
            else if(message.kind==='integrity') value={ok:app.service.verifyAll().ok};
            else throw Error('Unknown instrumentation request');
        }
        await send({id:message.id,value});
    } catch { await send({id:message?.id,error:'HOUR_APP_INSTRUMENTATION_FAILED'}).catch(()=>{}); await shutdown(1); }
})(); });
