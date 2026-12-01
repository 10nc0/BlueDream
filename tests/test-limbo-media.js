'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const axios=require('axios');
const {load}=require('./helpers/flood-fixture');
const {OrderedInpipe}=require('../lib/ordered-inpipe');
const {disposition}=require('../lib/delivery-policy');
const {MediaStaging}=require('../lib/media-staging');

test('limbo reuses Hermes multipart publication and Thoth attachment reads; nonces are destination-specific',async()=>{
    const bytes=Buffer.from('fixture bytes'),posts=[],reads=[],deletes=[];
    const packet=load('../../lib/packet-queue',{
        '../utils/ipfs-pinner':{pinJson:async()=>null},
        './outpipes/fetch-bytes':{fetchMediaBytes:async()=>({buffer:bytes})}
    });
    const queue=new OrderedInpipe({query:async()=>({rows:[{until_at:null}]})});
    queue.checkpoint=async(row,state)=>{row.delivery_state=structuredClone(state);};
    const deps={constants:{LIMBO_THREAD_ID:'999999999999999999',HERMES_TOKEN:'fixture-hermes'},
        bots:{thoth:{async fetchAttachment(...args){reads.push(args);return{url:'https://cdn.discordapp.com/fixture/file.mp4'};}}}};
    const staging=packet.createMediaStaging(queue,deps);
    const row={id:1,payload:{acceptance:{id:'fixture-acceptance'}},delivery_state:{flow:2,
        entry:{tenant:'tenant_1',index:1},staged:{key:'fixture-marker'}}};
    const post=axios.post,remove=axios.delete;
    axios.post=async(url,form,options)=>{
        const body=JSON.parse(form._streams.find(s=>typeof s==='string'&&s.startsWith('{"')));
        posts.push({url,body,authorization:options.headers.Authorization});
        return{data:{id:String(100+posts.length),attachments:[{id:'200'}]}};
    };
    axios.delete=async(url,options)=>{deletes.push({url,authorization:options.headers.Authorization});return{status:204};};
    try {
        await queue.run(row,async()=>{
            await staging.transport.upload(row,{buffer:bytes,filename:'file.mp4',contentType:'video/mp4'});
            await packet.sendToDiscordThread('111111111111111111',{}, {buffer:bytes,filename:'file.mp4'},deps);
        });
        assert.equal(posts.length,2);
        assert.match(posts[0].url,/999999999999999999/);
        assert.equal(posts[0].authorization,'Bot fixture-hermes');
        assert.notEqual(posts[0].body.nonce,posts[1].body.nonce);
        assert.equal(posts[0].body.enforce_nonce,true);
        const staged={threadId:deps.constants.LIMBO_THREAD_ID,messageId:'101',attachmentId:'200',key:'fixture-marker'};
        assert.deepEqual(await staging.transport.read(staged),bytes);
        assert.deepEqual(reads[0],[staged.threadId,'101','200','fixture-marker']);
        await staging.transport.remove(staged);
        assert.equal(deletes[0].authorization,'Bot fixture-hermes');
        assert.match(deletes[0].url,/999999999999999999\/messages\/101$/);
    } finally {axios.post=post;axios.delete=remove;}
});

test('an uncertain limbo upload is never confused with an uncertain customer publication',()=>{
    const row={payload:{acceptance:{at:new Date().toISOString()}},delivery_state:{
        deliveries:{'staging:limbo':{state:'started'}}
    }};
    assert.equal(disposition(row,Error('known book rejection')).disposition,'delayed');
    row.delivery_state.deliveries['thread:book']={state:'started'};
    assert.equal(disposition(row,Error('unknown book send')).disposition,'unconfirmed');
});

test('Thoth refreshes a specific attachment without using a writer or cached URL',async()=>{
    const ThothBot=require('../bots/thoth-bot'),bot=new ThothBot();
    const calls=[];
    bot.ready=true;
    bot.client={channels:{async fetch(id){calls.push(id);return{messages:{async fetch(options){
        calls.push(options);
        return{content:'temporary marker',attachments:new Map([['22',{url:'https://cdn.discordapp.com/fresh',size:5}]])};
    }}};}}};
    const file=await bot.fetchAttachment('11','12','22','marker');
    assert.equal(file.url,'https://cdn.discordapp.com/fresh');
    assert.deepEqual(calls[1],{message:'12',force:true,cache:false});
    await assert.rejects(bot.fetchAttachment('11','12','22','wrong-marker'),/marker mismatch/);
});

test('cleanup never deletes a canonical book attachment or guesses an unknown limbo message',async()=>{
    const statements=[],removed=[];
    const base={id:1,lease_token:'fixture-lease',delivery_state:{staged:{
        tenant:'tenant_1',key:'inpipe-staging/tenant_1/00000000-0000-0000-0000-000000000001',
        kind:'ledger',threadId:'1',messageId:'2'
    }}};
    const unknown={id:2,lease_token:'fixture-lease',delivery_state:{
        staged:{...base.delivery_state.staged,kind:undefined,messageId:undefined},
        deliveries:{'staging:1':{state:'started'}}
    }};
    const queue={
        transaction:work=>work({query:async()=>({rows:[base,unknown]})}),
        pool:{async query(sql){statements.push(sql);return{rows:[]};}}
    };
    const staging=new MediaStaging(queue,{remove:async m=>removed.push(m)});
    await staging.cleanup({authority:true});
    assert.equal(removed.length,0);
    assert.ok(statements.some(sql=>sql.includes('unconfirmed')));
});

test('a confirmed canonical attachment can be recovered after restart without its original source URL',async()=>{
    const bytes=Buffer.from([0xff,0xd8,0xff,0xe0]),reads=[];
    const row={delivery_state:{entry:{tenant:'tenant_1'}}};
    const staging=new MediaStaging({checkpoint:async(row,state)=>{row.delivery_state=state;}},{
        async read(ref){reads.push(ref);return bytes;},
        async upload(){throw Error('A confirmed book copy must not be uploaded to limbo again');}
    });
    const media=await staging.recoverLedger(row,'tenant_1',{threadId:'11',
        receipt:{data:{id:'12',attachments:[{id:'13',filename:'photo.jpg',content_type:'image/jpeg'}]}}});
    assert.deepEqual(media.buffer,bytes);
    assert.deepEqual(reads,[{kind:'ledger',threadId:'11',messageId:'12',attachmentId:'13'}]);
    assert.equal(row.delivery_state.staged.kind,'ledger');
    assert.equal(row.delivery_state.staged.state,'ready');
});
