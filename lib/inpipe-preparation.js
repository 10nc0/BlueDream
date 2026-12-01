'use strict';

const { deliveryContext } = require('./ordered-inpipe');
const {resolveOutput}=require('./output-resolver');

function confirmedMediaReference(row) {
    const book=row.delivery_state.bookSnapshot;
    if(!book) return null;
    const threadId=resolveOutput(book,'output_01').thread_id;
    const delivery=row.delivery_state.deliveries?.[`thread:${threadId}`];
    return delivery?.state==='done' && delivery.receipt?.data?.attachments?.[0]?.id
        ? {threadId,receipt:delivery.receipt}:null;
}

function hold(message) {
    return Object.assign(new Error(message), { code: 'INPIPE_HELD' });
}

// A persisted snapshot wins before any mutable book lookup on retry.
async function bookSnapshot(key, load) {
    const create = async () => {
        const book = await load();
        if (!book) throw hold('Book unavailable; explicit disposition required');
        return book;
    };
    const context = deliveryContext.getStore();
    return context ? context.memo(key, create) : create();
}

async function requireMedia(channel, msg, rawPayload) {
    if (!msg.hasMedia) return null;
    const context = deliveryContext.getStore();
    const staging = context?.staging;
    const tenant = context?.row.delivery_state.entry?.tenant;
    if (staging && tenant) {
        const staged = context.row.delivery_state.staged;
        if (staged?.state === 'ready' || staging.hasReceipt(context.row)) {
            const media=await staging.read(context.row,tenant);
            context.preparedMedia=media;
            return media;
        }
        if (staged?.state === 'deleted') throw Object.assign(new Error('Temporary media retention expired'), { code: 'INPIPE_MEDIA_EXPIRED' });
        const confirmed=confirmedMediaReference(context.row);
        if(confirmed) {
            const media=await staging.recoverLedger(context.row,tenant,confirmed);
            context.preparedMedia=media;
            return media;
        }
    }
    const media = await channel.downloadMedia(rawPayload.mediaUrl, rawPayload.mediaContentType, { signal: context?.signal });
    if (!media?.buffer?.length) {
        throw Object.assign(new Error('Attachment unavailable; retry required'), { code: 'INPIPE_MEDIA_FAILED' });
    }
    if (staging && tenant) {
        staging.metadata(media);
        context.preparedMedia=media;
    }
    return media;
}

module.exports = { hold, bookSnapshot, requireMedia, confirmedMediaReference };
