'use strict';

function hasData(value) {
    if (typeof value === 'string') return value.trim().length > 0;
    if (Buffer.isBuffer(value)) return value.length > 0;
    return !!value && typeof value === 'object' &&
        ((typeof value.data === 'string' && value.data.trim().length > 0) ||
         (Buffer.isBuffer(value.data) && value.data.length > 0));
}

function hasListData(value) {
    return Array.isArray(value) && value.some(hasData);
}

function hasStringData(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function normalizeSingleAttachment(value, fallbackName, fallbackType) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value) ||
        typeof value.data !== 'string' || !value.data.trim()) return null;
    return {
        name: value.name || fallbackName,
        data: value.data,
        type: value.type || fallbackType
    };
}

function hasContextAttachment(value) {
    if (typeof value === 'string') return value.trim().length > 0;
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(hasData);
    if (hasData(value)) return true;
    if (typeof value.text === 'string' && value.text.trim()) return true;
    if (typeof value.content === 'string' && value.content.trim()) return true;
    if (typeof value.extractedText === 'string' && value.extractedText.trim()) return true;
    return Array.isArray(value.files) && value.files.some(hasData);
}

function hasAttachmentPayload(body, zipExtracted, allowZipCandidate) {
    if (
        hasStringData(body.photo) || hasData(body.photo) ||
        hasStringData(body.audio) || hasData(body.audio) ||
        hasStringData(body.document) || hasData(body.document) ||
        hasListData(body.photos) ||
        hasListData(body.audios) ||
        hasListData(body.documents) ||
        hasContextAttachment(body.contextAttachments)
    ) return true;

    if (zipExtracted) {
        return hasListData(zipExtracted.photos) ||
            hasListData(zipExtracted.audios) ||
            hasListData(zipExtracted.documents);
    }

    return allowZipCandidate && typeof body.zipData === 'string' && body.zipData.trim().length > 0;
}

function validatePlaygroundRequest(body, { zipExtracted, allowZipCandidate = false } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { code: 'PLAYGROUND_INPUT_REQUIRED', error: 'Request body must be an object.' };
    }

    if (Object.prototype.hasOwnProperty.call(body, 'message') && typeof body.message !== 'string') {
        return { code: 'PLAYGROUND_INPUT_REQUIRED', error: 'Message must be a string.' };
    }

    if (typeof body.message === 'string' && body.message.trim().length > 0) return null;
    if (hasAttachmentPayload(body, zipExtracted, allowZipCandidate)) return null;

    return {
        code: 'PLAYGROUND_INPUT_REQUIRED',
        error: 'Enter a message or attach a photo, audio clip, or document.'
    };
}

function validatePlaygroundInput(body) {
    return validatePlaygroundRequest(body, { allowZipCandidate: true })?.error || null;
}

module.exports = {
    validatePlaygroundInput,
    validatePlaygroundRequest,
    hasContextAttachment,
    normalizeSingleAttachment
};
