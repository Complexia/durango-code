// Negotiate only MCP prompts. Command, sandbox and permission requests keep
// the non-interactive policy regardless of the thread's access mode.
export const codexMcpApprovalPolicy = {
  granular: {
    sandbox_approval: false, rules: false, skill_approval: false,
    request_permissions: false, mcp_elicitations: true,
  },
};

// A decline can become a saved site denial. Only a person choosing Decline
// may send it. Closing a run or an unsupported request always means cancel.
export const cancelElicitation = { action: 'cancel', content: null, _meta: null };

const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' ? value.trim() : '';

const fieldOptions = (field) => {
  if (field.type === 'boolean') return ['Yes', 'No'].map((label) => ({ label, description: '' }));
  const schema = field.type === 'array' ? field.items : field;
  if (!record(schema)) return null;
  const variants = schema.oneOf ?? schema.anyOf;
  // Show the actual wire value alongside any server-supplied title. Never
  // infer the effect of "Always" vs "Once" from a label, or apply a default.
  const options = variants !== undefined
    ? Array.isArray(variants) && variants.map((item) => ({ label: item?.const, description: text(item?.title) }))
    : schema.enum !== undefined
      ? Array.isArray(schema.enum) && schema.enum.map((label, index) => ({ label, description: text(schema.enumNames?.[index]) }))
      : null;
  if (options === null && ['string', 'number', 'integer'].includes(field.type)) return [];
  if (!options?.length || options.some(({ label }) => !text(label)) ||
      new Set(options.map(({ label }) => label)).size !== options.length) return null;
  return options;
};

const parseValue = ({ field, options }, values) => {
  if (field.type === 'array') {
    if (values.length < field.minItems || values.length > field.maxItems ||
        new Set(values).size !== values.length) return undefined;
  } else if (values.length !== 1) return undefined;
  if (options.length && values.some((value) => !options.some(({ label }) => label === value))) return undefined;
  const [value] = values;
  if (field.type === 'array') return values;
  if (field.type === 'boolean') return value === 'Yes';
  if (field.type === 'number' || field.type === 'integer') {
    const n = Number(value);
    if (!Number.isFinite(n) || (field.type === 'integer' && !Number.isSafeInteger(n)) ||
        n < field.minimum || n > field.maximum) return undefined;
    return n;
  }
  const length = [...value].length;
  if (length < field.minLength || length > field.maxLength) return undefined;
  return value;
};

// Reuse the existing question card, but keep server-controlled property names
// out of renderer state and never copy raw request metadata to the renderer.
export const createCodexElicitation = (params) => {
  const { serverName, mode, message, requestedSchema } = params;
  if (!text(serverName) || !text(message)) return null;
  const urlMode = mode === 'url';
  let detail = message;
  const fields = [];
  if (urlMode) {
    // No navigation or shell.openExternal. Display a normalized plain-text
    // address only. Acceptance requires a separate explicit confirmation.
    let url;
    try { url = new URL(params.url); } catch { return null; }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) return null;
    detail += '\n\nOpen this address yourself if you trust it. Confirm after completing the request.\n' + url.href;
  } else {
    if (!['form', 'openai/form', 'openaiForm'].includes(mode) || !record(requestedSchema)) return null;
    const { type, properties, required = [] } = requestedSchema;
    if ((type && type !== 'object') || !record(properties) || !Array.isArray(required) ||
        required.some((key) => typeof key !== 'string' || !Object.hasOwn(properties, key))) return null;
    for (const [key, field] of Object.entries(properties)) {
      if (!record(field) || (field.type && !['array', 'boolean', 'integer', 'number', 'string'].includes(field.type))) return null;
      if (['minItems', 'maxItems', 'minimum', 'maximum', 'minLength', 'maxLength'].some((name) =>
        field[name] !== undefined && !Number.isFinite(field[name]))) return null;
      const options = fieldOptions(field);
      if (!options) return null;
      fields.push({ id: 'field' + fields.length, key, field, options, required: required.includes(key) });
    }
  }

  const approve = urlMode ? 'Completed' : 'Approve';
  const questions = [{
    id: 'mcp_decision', header: 'MCP request', question: 'Do you agree to this request from ' + serverName + '?',
    allowCustom: false, options: [
      { label: approve, description: '' },
      { label: 'Decline', description: 'Deny this request. The server may remember your choice.' },
      { label: 'Cancel', description: 'Dismiss without deciding.' },
    ],
  }];
  for (const { id, key, field, options, required } of fields) {
    const multiSelect = field.type === 'array';
    const bounds = multiSelect ? [field.minItems, field.maxItems]
      : field.type === 'string' ? [field.minLength, field.maxLength] : [field.minimum, field.maximum];
    const hint = [text(field.format) || field.type, bounds[0] != null && 'min ' + bounds[0],
      bounds[1] != null && 'max ' + bounds[1], !required && 'optional'].filter(Boolean).join(', ');
    questions.push({
      id, header: key, question: [text(field.title) || key, hint && '(' + hint + ')', text(field.description)].filter(Boolean).join(' '),
      required: required && (!multiSelect || field.minItems > 0), multiSelect, allowCustom: !options.length, options,
    });
  }

  const answer = (answers) => {
    const decision = answers?.mcp_decision;
    if (!Array.isArray(decision) || decision.length !== 1) return null;
    if (decision[0] === 'Cancel') return cancelElicitation;
    if (decision[0] === 'Decline') return { ...cancelElicitation, action: 'decline' };
    if (decision[0] !== approve) return null;
    const entries = [];
    let persist = null;
    for (const spec of fields) {
      const values = answers[spec.id] ?? [];
      if (!Array.isArray(values) || values.some((value) => !text(value))) return null;
      if (!values.length && !spec.required) continue;
      const value = parseValue(spec, values);
      if (value === undefined) return null;
      entries.push([spec.key, value]);
      if (['approval', 'persist'].includes(spec.key) && spec.options.length && ['session', 'always'].includes(value) &&
          [params._meta?.persist].flat().includes(value)) persist = value;
    }
    return { action: 'accept', content: urlMode ? null : Object.fromEntries(entries), _meta: persist ? { persist } : null };
  };
  return { questions, detail, answer };
};
