// The stand-payment initiate route refuses a request whose `expectedAmountCents` is missing or
// stale (409, code `stand-price-changed`, current quotes). Contract checks that only care about
// what happens AFTER a valid request wrap the route's POST with this: it sends the request as
// written, and when the route answers with that refusal it re-sends the identical request with the
// server's own quote for the requested size. Nothing about the amount is invented here.

const PRICE_CHANGED_CODE = 'stand-price-changed';

async function refusalQuotes(response) {
  if (response.status !== 409) return null;
  try {
    const body = await response.clone().json();
    return body?.code === PRICE_CHANGED_CODE && Array.isArray(body.quotes) ? body.quotes : null;
  } catch {
    return null;
  }
}

export function withExpectedAmount(routeModule) {
  const rawPost = routeModule.POST;
  const POST = async (request) => {
    const text = await request.clone().text();
    const rebuild = (bodyText) =>
      new Request(request.url, { method: request.method, headers: request.headers, body: bodyText });
    const first = await rawPost(rebuild(text));
    const quotes = await refusalQuotes(first);
    if (!quotes) return first;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return first;
    }
    const quote = quotes.find((q) => q.size === parsed?.boothSize);
    if (!quote || parsed.expectedAmountCents !== undefined) return first;
    return rawPost(rebuild(JSON.stringify({ ...parsed, expectedAmountCents: quote.amountCents })));
  };
  return { ...routeModule, POST };
}
