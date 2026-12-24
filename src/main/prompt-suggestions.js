// Shared Codex servers can sample the finished turn directly. Everywhere
// else, let the active model supply optional metadata in the same response.
// This preserves the exact session, model and billing route (including fx)
// without running another agent or falling back to a utility model.
export const promptSuggestionMode = (providerId, input, sharedCodex) => {
  if (providerId === 'claude' || !input.humanOrigin || input.spawnedSubagent || input.aside ||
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

// Hold only a possible final metadata line, even when split across many
// deltas. A marker quoted in the body (e.g. a code sample) stays visible.
export const createPromptSuggestionStream = (emit) => {
  let pending = '';
  let hasAnswer = false;
  const write = (text) => {
    if (!text) return;
    if (!hasAnswer && /\S/.test(text)) hasAnswer = true;
    emit(text);
  };
  return {
    push(chunk) {
      const text = pending + chunk;
      pending = '';
      // Bound the lookback even for long code blocks or whitespace.
      const tail = text.slice(-512);
      const trimmed = tail.trimEnd();
      let start = trimmed.lastIndexOf('\n');
      const line = trimmed.slice(start + 1).trimStart();
      const candidate = line.startsWith('<') && markers.some((tag) => tag.startsWith(line) || line.startsWith(tag));
      if (!candidate) {
        // The newline itself may be the first chunk of the next line.
        start = tail.lastIndexOf('\n');
        if (start < trimmed.length) {
          if (!tail.endsWith('\r')) return write(text);
          start = tail.length - 1;
        }
      } else if (start < 0 && (hasAnswer || text.length > tail.length)) {
        return write(text);
      }
      if (start > 0 && tail[start - 1] === '\r') start--;
      const split = text.length - tail.length + Math.max(0, start);
      pending = text.slice(split);
      write(text.slice(0, split));
    },
    finish() {
      const line = pending.trim();
      const marker = markers.find((tag) => line.startsWith(tag));
      if (!marker) {
        write(pending);
        return '';
      }
      if (!hasAnswer || !line.endsWith('-->')) return '';
      const suggestion = cleanPromptSuggestion(line.slice(marker.length, -3));
      return suggestion === 'TEXT' || suggestion.includes('-->') ? '' : suggestion;
    },
  };
};
