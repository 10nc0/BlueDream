/* Application SSE framing and answer ownership, shared by the browser and offline tests. */
(function (root) {
    'use strict';

    // Audit confidence belongs to the badge, not an LLM-authored footer.
    // Preserve confidence discussions and code examples, removing only metadata lines.
    function cleanAnswer(text, streaming = false) {
        let fence = null;
        const lines = String(text).split('\n');
        const confidenceMetadata = /^Confidence\s*:\s*(?:\d{1,3}(?:[.,]\d+)?\s*%|%\s*\d{1,3}(?:[.,]\d+)?)$/i;
        return lines.filter((line, index) => {
            const marker = line.match(/^\s*(`{3,}|~{3,})/);
            if (marker) {
                if (!fence) fence = marker[1];
                else if (fence[0] === marker[1][0] && marker[1].length >= fence.length &&
                    !line.slice(marker[0].length).trim()) fence = null;
                return true;
            }
            if (fence) return true;
            const plain = line.replace(/[*_]/g, '').trim();
            if (confidenceMetadata.test(plain)) return false;
            if (streaming && index === lines.length - 1 && plain &&
                ('confidence:'.startsWith(plain.toLowerCase()) ||
                 /^Confidence\s*:\s*[\d.\s%]*$/i.test(plain))) return false;
            return true;
        }).join('\n');
    }

    class PlaygroundStream {
        constructor(onEvent) {
            this.onEvent = onEvent;
            this.decoder = new TextDecoder('utf-8', { fatal: true });
            this.pending = '';
            this.data = [];
            this.frameChars = 0;
            this.content = '';
            this.phase = 'waiting';
            this.answerId = null;
            this.audit = null;
            this.terminal = false;
        }

        push(bytes) {
            this.read(this.decoder.decode(bytes, { stream: true }));
        }

        read(text, eof = false) {
            this.pending += text;
            if (this.pending.length > 1024 * 1024) throw new Error('Response frame is too large.');
            let end;
            while ((end = this.pending.search(/[\r\n]/)) !== -1) {
                if (!eof && end === this.pending.length - 1 && this.pending[end] === '\r') break;
                const line = this.pending.slice(0, end);
                const size = this.pending.slice(end, end + 2) === '\r\n' ? 2 : 1;
                this.pending = this.pending.slice(end + size);
                this.line(line);
            }
            if (eof) {
                if (this.pending) this.line(this.pending);
                this.pending = '';
                this.line('');
            }
        }

        line(line) {
            if (this.terminal) return;
            if (line.startsWith('data:')) {
                this.data.push(line.slice(5).replace(/^ /, ''));
                this.frameChars += line.length;
                if (this.frameChars > 1024 * 1024)
                    throw new Error('Response frame is too large.');
            } else if (!line && this.data.length) {
                const json = this.data.join('\n');
                this.data = [];
                this.frameChars = 0;
                if (json !== '[DONE]') this.event(JSON.parse(json));
            }
        }

        event(event) {
            if (this.terminal || !event || typeof event !== 'object') return;
            if (event.answerId && this.answerId && event.type !== 'draft' &&
                event.answerId !== this.answerId) return;
            if (event.type === 'draft') {
                if (this.phase === 'final' || typeof event.answerId !== 'string' || !event.answerId) return;
                if (this.answerId === event.answerId) return;
                this.answerId = event.answerId;
                this.content = '';
                this.audit = null;
                this.phase = 'draft';
                this.onEvent({ type: 'content', content: '' });
            } else if (event.type === 'draft-token' || event.type === 'token') {
                if (typeof event.content !== 'string') return;
                if (event.type === 'draft-token') {
                    if (this.phase !== 'draft' || event.answerId !== this.answerId) return;
                } else if (this.phase !== 'final') {
                    this.content = '';
                    this.phase = 'final';
                }
                this.content += event.content;
                this.onEvent({ type: 'content', content: cleanAnswer(this.content, true) });
                return;
            } else if (event.type === 'audit') {
                this.audit = event.audit;
            } else if (event.type === 'done') {
                this.content = cleanAnswer(typeof event.fullContent === 'string' ? event.fullContent : this.content);
                this.terminal = true;
                this.onEvent({ ...event, fullContent: this.content, audit: this.audit });
                return;
            } else if (event.type === 'error') {
                this.terminal = true;
            }
            this.onEvent(event);
        }

        finish() {
            if (this.terminal) return;
            this.read(this.decoder.decode(), true);
            if (!this.terminal) {
                const error = new Error('The response ended before completion. The incomplete answer was not saved.');
                error.code = 'PLAYGROUND_STREAM_INCOMPLETE';
                throw error;
            }
        }
    }

    const api = { PlaygroundStream, cleanAnswer };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.PlaygroundResponse = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
