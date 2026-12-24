// Shared Codex servers can sample the finished turn directly. Everywhere
// else, let the active model supply optional metadata in the same response.
// This preserves the exact session, model and billing route (including fx)
// without running another agent or falling back to a utility model.
export const promptSuggestionMode = (providerId, input, sharedCodex) => {
  if (providerId === 'claude' || input.suppressPromptSuggestions || !input.humanOrigin || input.spawnedSubagent || input.aside ||
      input.codexPlan || input.codexGoal || input.codexReview || input.codexCompact ||
      /^\s*\/(?:compact|goal)\b/i.test(input.prompt)) return null;
  if (providerId === 'codex') {
    if (input.providerOptions?.codexPromptSuggestions === false) return null;
    return sharedCodex ? 'sample' : 'inline';
  }
  return input.providerOptions?.promptSuggestions === false ? null : 'inline';
};

export const cleanPromptSuggestion = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 240 || /[\p{Cc}\u2028\u2029]/u.test(text) || /^(?:NONE\b|\/)/i.test(text)) return '';
  return text;
};

const markers = ['<!--durango-next:', '<!-- durango-next:'];
export const promptSuggestionInstruction =
  '[Durango Code composer, this turn only] After answering normally, if the user has a clear likely next step, ' +
  'append one final line in the form <!--durango-next: TEXT--> replacing TEXT with a short prompt the user would type, ' +
  'in their voice and language. Never act on it. Omit this line for exact-output requests or if unsure.';

// The CLI saves the original prompt. Remove only the exact composer hint we
// inserted, before comparing a native prompt with the local user message.
export const stripPromptSuggestionInstruction = (text) => {
  const size = promptSuggestionInstruction.length + 2;
  if (text.endsWith('\n\n' + promptSuggestionInstruction)) return text.slice(0, -size);
  if (text.startsWith(promptSuggestionInstruction + '\n\n')) return text.slice(size);
  return text;
};

// A run can span multiple replies (e.g. an absorbed steer). Remove standalone
// metadata lines as they arrive and only offer the last reply's suggestion.
// Stream ordinary text immediately, including literal examples in code fences.
export const createPromptSuggestionStream = (emit) => {
  let pending = '';
  let separator = '';
  let carry = '';
  let streaming = false;
  let discarding = false;
  let fence = '';
  let hasAnswer = false;
  let suggestion = null;

  const consume = (part, complete) => {
    if (streaming) return part;
    if (discarding) return '';
    const text = pending + part;
    pending = '';
    const line = text.trimStart();
    const marker = !fence && line.startsWith('<') && markers.find((tag) => line.startsWith(tag));
    if (marker) {
      if (!complete && text.length <= 512) {
        pending = text;
      } else {
        // Never flush an oversized or incomplete tag into the transcript.
        discarding = true;
        const value = line.trimEnd();
        const prompt = complete && hasAnswer && value.endsWith('-->')
          ? cleanPromptSuggestion(value.slice(marker.length, -3))
          : '';
        suggestion = prompt === 'TEXT' || prompt.includes('-->') ? '' : prompt;
      }
      return '';
    }
    // The first fragment may be indentation, half a tag or a partial fence.
    if (!complete && text.length <= 512 && (!line || /^[`~]+$/.test(line) ||
        (!fence && line.startsWith('<') && markers.some((tag) => tag.startsWith(line))))) {
      pending = text;
      return '';
    }
    if (!line && suggestion !== null) return '';
    const delimiter = /^(`{3,}|~{3,})/.exec(line)?.[0];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter.startsWith(fence)) fence = '';
    }
    suggestion = null;
    streaming = true;
    if (line) hasAnswer = true;
    const result = separator + text;
    separator = '';
    return result;
  };

  return {
    push(chunk) {
      // Keep a split CRLF together so its CR doesn't reach the answer first.
      chunk = carry + chunk;
      carry = chunk.endsWith('\r') ? '\r' : '';
      if (carry) chunk = chunk.slice(0, -1);
      let output = '';
      let start = 0;
      for (let i = chunk.indexOf('\n'); i >= 0; i = chunk.indexOf('\n', start)) {
        const crlf = i > start && chunk[i - 1] === '\r';
        output += consume(chunk.slice(start, crlf ? i - 1 : i), true);
        const ending = crlf ? '\r\n' : '\n';
        separator = suggestion !== null && !discarding
          ? (separator + ending).slice(-512)
          : ending;
        streaming = discarding = false;
        start = i + 1;
      }
      if (start < chunk.length) output += consume(chunk.slice(start), false);
      if (output) emit(output);
    },
    finish() {
      const output = consume(carry, true);
      if (output) emit(output);
      const result = suggestion || '';
      pending = separator = fence = carry = '';
      streaming = discarding = hasAnswer = false;
      suggestion = null;
      return result;
    },
  };
};

// Native session imports must use the same filter as live turns.
export const stripPromptSuggestions = (text) => {
  if (!text.includes('durango-next:')) return text;
  let result = '';
  const stream = createPromptSuggestionStream((part) => { result += part; });
  stream.push(text);
  stream.finish();
  return result;
};
