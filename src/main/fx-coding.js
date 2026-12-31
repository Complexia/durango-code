// Only the desktop holds the session credential that can authorize a turn.
// A model alias binds every fx request in the turn to the same budget.
export const codingModels = [
  { id: 'venice/text/deepseek-v4-1-flash-1214-unrestricted', label: 'DeepSeek V4.1 Flash · Uncensored' },
  { id: 'venice/text/obliteratus-kimi-k3-1-pro', label: 'Kimi K3.1 Pro · Uncensored' },
];

export async function authorizeCodingTurn(slug, credentials, { session, confirm, topUp }) {
  const model = codingModels.find(item => item.id === slug);
  if (!model || !credentials?.keyId) throw Error('Sign in to Durango Code to use Uncensored.');
  const request = async (path, body) => {
    const token = body ? (await session())?.token : credentials.key;
    if (!token) throw Error('Sign in to Durango Code again.');
    const response = await fetch(new URL(path, credentials.baseUrl), {
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(10000),
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw Error(response.status === 409 ? 'Rates changed. Review the new quote before sending.'
      : response.status === 403 ? 'Use your personal Durango account and reconnect the desktop.'
      : response.status === 402 ? 'Add Durango credits to continue.' : 'Could not verify Uncensored access and pricing. Try again.');
    return response.json();
  };
  const quote = await request('/api/v1/coding-run?model=' + encodeURIComponent(slug));
  if (!quote.eligible || !(quote.balance > 0)) {
    const choice = await confirm({
      message: 'Add Durango credits to use Uncensored',
      detail: 'Start with $5 for 500 credits, or use Pro or Ultra. Return here and resend after checkout.',
      buttons: ['Cancel', 'Buy credits'], cancelId: 0, defaultId: 0,
    });
    if (choice.response === 1) await topUp();
    throw Error('No credits spent. Retry after adding credits.');
  }
  const [input, output, cached] = quote.rates;
  const choice = await confirm({
    message: model.label + ' · Set a limit for this turn',
    detail: 'Venice receives the prompt, workspace context and tool results. Normal Code history and sync settings apply.\n\n' +
      'Personal balance ' + quote.balance.toFixed(2) + ' credits · 1 credit = $0.01\n' +
      '$' + input + ' input / $' + output + ' output / $' + cached + ' cached per million tokens.\n\n' +
      'Choose a maximum across all calls. You pay for usage only. By continuing you confirm you are 18+ and an adult where you live.',
    buttons: ['Cancel', '25 credits', '100 credits', '500 credits'], cancelId: 0, defaultId: 0,
  });
  const limit = [0,25,100,500][choice.response];
  if (!limit) throw Error('Turn cancelled before spending credits.');
  const { id } = await request('/api/desktop-auth/coding-run', {
    model: slug, keyId: credentials.keyId, adult: true, rates: quote.rates, limit,
  });
  if (!/^fx-[a-f0-9-]{36}$/.test(id)) throw Error('Could not authorize this turn.');
  return {
    id, limit,
    receipt: async () => {
      const { used } = await request('/api/v1/coding-run?id=' + id);
      return used.toFixed(4) + ' of ' + limit + ' Durango credits used';
    },
  };
}
