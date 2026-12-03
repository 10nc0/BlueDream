'use strict';

const CONFIDENCE_LINE = /^confidence\s*:\s*%?\s*\d{1,3}(?:[.,]\d+)?\s*%?$/i;

function stripConfidenceMetadataLines(answer) {
  const lines = String(answer).split('\n');
  const visibleLines = [];
  let fenceChar = null;
  let fenceLength = 0;

  for (const line of lines) {
    const fence = line.trim().match(/^(`{3,}|~{3,})/);
    if (fence) {
      const marker = fence[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLength = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLength) {
        fenceChar = null;
        fenceLength = 0;
      }
      visibleLines.push(line);
      continue;
    }

    if (fenceChar) {
      visibleLines.push(line);
      continue;
    }

    const normalized = line.replace(/[*_]/g, '').trim();
    if (!CONFIDENCE_LINE.test(normalized)) visibleLines.push(line);
  }

  return visibleLines.join('\n');
}

module.exports = { stripConfidenceMetadataLines };
