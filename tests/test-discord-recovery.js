'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const axios=require('axios');
const {OrderedInpipe}=require('../lib/ordered-inpipe');
const {createSendToLedger,splitMessageIntoChunks}=require('../lib/discord-webhooks');
const {routeUserOutput}=require('../lib/outpipes/router');

function harness() {
    const row={id:7,payload:{acceptance:{id:'fixture-acceptance'}},
        delivery_state:{flow:2,entry:{index:7,book:'tenant_1:b1',tenant:'tenant_1'}}};
    let deadline;
    const queue=new OrderedInpipe({
        query:async(text,values)=>({rows:[{until_at:row.delivery_state.cooldowns?.[values?.[0]] || null}]})
    },{timers:{setTimeout(fn){deadline=fn;return 1;},clearTimeout(){}}});
    queue.checkpoint=async(row,state)=>{row.delivery_state=structuredClone(state);};
    return{row,queue,expire:()=>deadline()};
}

test('webhook ledger 25-second 429 does not sleep/repost after its attempt authority',{timeout:3000},async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout']});
    const {queue,row}=harness(),original=axios.post;
    let posts=0;
    const send=createSendToLedger({},'https://discord.invalid/fixture');
    axios.post=async()=>{
        posts++;
        throw Object.assign(Error('fixture 429'),{response:{status:429,data:{retry_after:25}}});
    };
    try {
        await assert.rejects(queue.run(row,()=>send({content:'fixture'})),e=>e.response?.status===429);
        assert.equal(posts,1);
        assert.ok(Object.values(row.delivery_state.cooldowns).some(until=>Date.parse(until)-Date.now()===25000));
        await assert.rejects(queue.run(row,()=>send({content:'fixture'})),{code:'INPIPE_DESTINATION_COOLDOWN'});
        assert.equal(posts,1,'shared cooldown must reject without a second HTTP request');
        t.mock.timers.tick(30000);
        await Promise.resolve();
        assert.equal(posts,1,'no hidden 25-second sleep/retry may survive the attempt');
    } finally {axios.post=original;}
});

test('webhook ledger propagates cancellation and never publishes when a stalled attempt expires',{timeout:3000},async()=>{
    const {queue,row,expire}=harness(),original=axios.post;
    let entered,signal,posts=0;
    const ready=new Promise(resolve=>{entered=resolve;});
    const send=createSendToLedger({},'https://discord.invalid/fixture');
    axios.post=async(url,payload,options)=>{
        posts++;signal=options.signal;
        assert.equal(options.timeout,10000);
        entered();
        return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));
    };
    try {
        const result=queue.run(row,()=>send({content:'fixture'}));
        const rejected=assert.rejects(result,{code:'INPIPE_ATTEMPT_TIMEOUT'});
        await ready;expire();await rejected;
        assert.equal(signal.aborted,true);
        assert.equal(posts,1);
        assert.equal(row.delivery_state.deliveries['ledger:chunk:0'].state,'started');
    } finally {axios.post=original;}
});

test('late recovery preserves confirmed subscriber chunk boundaries byte-for-byte',async()=>{
    const {queue,row}=harness(),original=axios.post;
    const content='abcdefghijklmnopqrstuvwxyz'.repeat(175),accepted=[],attempted=[];
    const book={outpipes_user:[{type:'discord',url:'https://discord.invalid/fixture'}]};
    let fail=true;
    axios.post=async(url,payload)=>{
        attempted.push(payload.content);
        if(attempted.length===2 && fail) {fail=false;throw Object.assign(Error('fixture 429'),{
            response:{status:429,data:{retry_after:0}}
        });}
        accepted.push(payload.content);
        return{data:{id:String(accepted.length)}};
    };
    try {
        await assert.rejects(queue.run(row,()=>routeUserOutput({text:content},{},book)),e=>e.response?.status===429);
        const first=accepted[0];
        row.delivery_state.gap=true;
        row.delivery_state.cooldowns={};
        await queue.run(row,()=>routeUserOutput({text:content},{},book));
        const expected=splitMessageIntoChunks(`Entry #7\n${content}`,2000);
        assert.deepEqual(accepted,expected);
        assert.equal(accepted[0],first);
        assert.equal(attempted.filter(s=>s===first).length,1,'accepted chunk 0 must not repeat');
        assert.equal(attempted[1],attempted[2],'rejected chunk 1 must not shift when its entry becomes late');
        assert.ok(row.delivery_state.discordChunks['outpipe:0']);
    } finally {axios.post=original;}
});

test('long subscriber chunks carry unique internal references but print only the entry label',async()=>{
    const {queue,row}=harness(),original=axios.post;
    const packets=[];
    axios.post=async(_url,payload)=>{
        packets.push(payload.content);
        return{data:{id:`receipt-${packets.length}`}};
    };
    const book={outpipes_user:[{
        type:'discord',
        url:'https://discord.invalid/api/webhooks/123456/fixture?thread_id=400000000000000001'
    }]};
    const text=`Entry #7\nRef: fixture-acceptance\n${'Long body text '.repeat(500)}`;
    try {
        await queue.run(row,()=>routeUserOutput({text,packet_ref:'fixture-acceptance'},{},book));
        const stages=Object.entries(row.delivery_state.deliveries)
            .filter(([stage])=>stage.startsWith('outpipe:0:chunk'));
        assert.ok(stages.length>1);
        assert.equal(new Set(stages.map(([,value])=>value.attempt.reconcile.marker)).size,stages.length);
        assert.equal(new Set(stages.map(([,value])=>value.attempt.reconcile.reference)).size,stages.length);
        for(const content of packets) {
            assert.match(content,/^Entry #7(?: · part \d+\/\d+)?\n/);
            assert.doesNotMatch(content,/Ref:|fixture-acceptance/,'internal references are never printed');
        }
    } finally {axios.post=original;}
});

test('a video retry reads payloads frozen by an older build (bare payload shape)',async()=>{
    const {queue,row}=harness(),original=axios.post;
    const legacy={username:'+620 [Fixture]',avatar_url:'https://cdn.discordapp.com/embed/avatars/0.png',
        content:'Late arrival — original entry #7\n',embeds:[]};
    row.delivery_state.discordChunks={'outpipe:0':[legacy]};
    let sent;
    axios.post=async(_url,form)=>{
        sent=await new Promise(resolve=>{const parts=[];form.on('data',d=>parts.push(Buffer.from(d)));
            form.on('end',()=>resolve(Buffer.concat(parts).toString('latin1')));form.resume();});
        return{data:{id:'receipt-1',attachments:[{id:'a1'}]}};
    };
    const book={outpipes_user:[{type:'discord',url:'https://discord.invalid/api/webhooks/123456/fixture'}]};
    try {
        await queue.run(row,()=>routeUserOutput({text:'x',media_type:'video/mp4',
            media_url:'https://cdn.discordapp.com/attachments/1/2/clip.mp4'},
            {mediaBuffer:Buffer.from('fixture-video'),mediaContentType:'video/mp4',mediaFilename:'clip.mp4'},book));
        const json=/name="payload_json"\r\n\r\n(.*)\r\n/.exec(sent)?.[1];
        assert.ok(json,'payload_json part present');
        assert.equal(JSON.parse(Buffer.from(json,'latin1').toString('utf8')).content,legacy.content);
        assert.match(sent,/filename="clip\.mp4"/);
    } finally {axios.post=original;}
});
