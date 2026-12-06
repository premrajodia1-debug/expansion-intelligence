import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const TAVILY_API_KEY = process.env.TAVILY_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';

function send(res, status, payload, contentType = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk.toString();
    if (body.length > 1_000_000) throw Object.assign(new Error('Request body is too large.'), { status: 413 });
  }
  try { return JSON.parse(body || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON request.'), { status: 400 }); }
}

function clean(value, max = 180) {
  return String(value ?? '').trim().replace(/[\u0000-\u001f]/g, ' ').slice(0, max);
}

async function searchMarket(input) {
  const company = clean(input.company || input.product || 'Business', 160);
  const home = clean(input.homeMarket || input.home_market || 'unspecified home market', 100);
  const target = clean(input.targetMarket || input.target_market || 'unspecified target market', 100);
  const industry = clean(input.industry || 'General industry', 180);
  const budget = Number(input.budget) || 0;
  const currency = clean(input.budgetCurrency || 'EUR', 8);

  // Separate searches reduce the chance that broad queries return only generic trend articles.
  const currentYear = new Date().getFullYear();
  const industryLower = industry.toLowerCase();
  const regulatoryFocus = /beauty|cosmetic|skincare|haircare|fragrance|personal care/.test(industryLower)
    ? 'product safety, cosmetics classification, ingredient restrictions, labelling, import and marketing authorization'
    : /food|beverage|agri|agriculture/.test(industryLower)
      ? 'food safety, product standards, ingredient rules, labelling, import permits and customs'
      : /software|technology|digital|ai|fintech|financial|payment|data/.test(industryLower)
        ? 'market-specific licensing, data protection, cybersecurity, consumer protection and cross-border rules'
        : 'sector-specific licensing, product standards, safety requirements, labelling, import permits and customs';

  const queries = [
    `${target} ${industry} market size demand customer trends ${currentYear} ${company}`,
    `${target} ${industry} competitors pricing distribution channels market entry ${company}`,
    `${target} ${industry} ${regulatoryFocus} official government regulator ${home}`
  ];

  const searchOne = async (query) => {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${TAVILY_API_KEY}` },
      body: JSON.stringify({
        query: `${query}. Focus on reliable and recent sources; prefer official regulators, government trade agencies, industry associations and reputable market research.`,
        search_depth: 'basic', topic: 'general', max_results: 4,
        include_answer: false, include_raw_content: false
      }),
      signal: AbortSignal.timeout(45000)
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('Tavily API error:', data);
      throw new Error(data.detail?.error || data.error || 'Market research search failed.');
    }
    return Array.isArray(data.results) ? data.results : [];
  };

  const batches = await Promise.all(queries.map(searchOne));
  const byUrl = new Map();
  for (const item of batches.flat()) {
    if (typeof item.url !== 'string' || !/^https?:\/\//i.test(item.url)) continue;
    const existing = byUrl.get(item.url);
    const candidate = {
      title: clean(item.title || 'Research source', 240),
      url: item.url,
      content: clean(item.content || '', 1100),
      publishedDate: clean(item.published_date || item.publishedDate || '', 40),
      score: Number(item.score) || 0
    };
    if (!existing || candidate.score > existing.score || candidate.content.length > existing.content.length) byUrl.set(item.url, candidate);
  }
  const preferredDomain = (url) => {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return /\.gov(?:\.|$)|\.go\.[a-z.]+$|\.eu$/.test(host)
        || /mhlw\.go\.jp|meti\.go\.jp|customs\.go\.jp|europa\.eu|who\.int|oecd\.org|worldbank\.org|trade\.gov/.test(host)
        ? 1 : 0;
    } catch { return 0; }
  };
  const results = [...byUrl.values()]
    .sort((a,b) => (preferredDomain(b.url) - preferredDomain(a.url)) || (b.score-a.score))
    .slice(0, 10)
    .map((item,index) => ({ ...item, sourceId: `S${index+1}` }));
  return { answer: '', results, queryCount: queries.length };
}

function buildPrompt(input, research) {
  const evidence = (research.results || []).map(item => ({
    id: item.sourceId,
    title: clean(item.title, 150),
    url: item.url,
    publishedDate: clean(item.publishedDate, 30) || 'not supplied',
    retrievedExcerpt: clean(item.content, 720)
  }));
  return `You are a senior international market-entry consultant writing a decision memo for a founder and a consulting audience. The report must be analytical, specific, skeptical and evidence-traceable.

CLIENT SCENARIO
Company/product: ${clean(input.company,160)}
Home market: ${clean(input.homeMarket,100)}
Target market: ${clean(input.targetMarket,100)}
Industry/subsector: ${clean(input.industry,180)}
Available budget: ${Number(input.budget)||0} ${clean(input.budgetCurrency||'EUR',8)}

RETRIEVED SOURCES (use only these source IDs and URLs)
${JSON.stringify(evidence)}

DELIVERABLE
Write approximately 900–1,200 words in Markdown, with a clear title and these sections:
1. Executive decision: enter / pilot / defer / reject, plus the 3 decisive reasons.
2. Market demand and customer fit: identify the specific customer segments and evidence; include market size or growth only if a source excerpt actually provides a number, geography, date and metric.
3. Competitor landscape: name competitors only when present in sources; compare positioning, channel or price only when evidenced. If the evidence does not support a meaningful comparison, say so.
4. Pricing and willingness to pay: separate sourced price observations from hypotheses to test.
5. Route to market: recommend channels and explain why they fit the budget and customer.
6. Regulation and operating readiness: separate sourced requirements from items requiring confirmation with the relevant regulator or local expert.
7. Budget and economics: assess what the stated budget can plausibly fund; do not invent costs, margins, conversion rates or revenue forecasts. State missing inputs needed for a financial model.
8. 90-day validation plan: workstream, action, measurable output and decision gate for days 1–30, 31–60 and 61–90.
9. Risks, assumptions and unresolved questions.
10. Final go/no-go checklist.
11. Evidence quality: list the most important supported findings and material evidence gaps.

STRICT EVIDENCE RULES
- Cite factual claims inline using exactly [S1], [S2], etc. A citation must point to a source excerpt that directly supports that claim. Multiple citations are allowed, e.g. [S1] [S3].
- Never invent facts, statistics, market sizes, growth rates, market shares, competitor names, prices, regulations, publication dates, quotations or URLs.
- Do not use bare numeric citations such as [1]. Do not cite a source merely because its title sounds relevant; the retrieved excerpt must support the statement.
- If a material claim has no supporting excerpt, label it “Not verified in retrieved sources” and turn it into a validation task.
- Distinguish clearly between SOURCED FACT, ANALYST INTERPRETATION and ASSUMPTION. Do not present an assumption as evidence.
- State publication date as “not supplied” when absent. Do not imply the research is exhaustive or independently audited.
- Treat the current date as the report date, not as evidence that a source or market statistic is from that year.
- In the 90-day plan, describe all actions as proposed future actions unless retrieved evidence explicitly confirms they have already happened.
- In the final go/no-go checklist, use statuses such as “Not started”, “To verify” or “Pending” by default. Never mark an activity complete, claim an NDA was signed, a notification was accepted, a store was stocked, sales were achieved, or customer feedback was collected unless a retrieved source explicitly proves it for this client.
- Reconcile every budget line arithmetically to the stated total. Clearly label each amount as sourced, illustrative estimate or unknown. Do not invent detailed costs to force a total to match the available budget.
- Do not infer willingness to pay from general interest in a category. Treat price points and willingness-to-pay as hypotheses unless direct evidence supports them.
- Avoid generic country praise and generic consulting filler. Tie every recommendation to this company, subsector, target market and budget.
- No fabricated scoring model. If evidence is insufficient, make a conditional recommendation and explain what would change it.
- End with a short source limitation note. Do not reproduce the source list; the application displays it separately.`;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
      const filePath = path.join(__dirname, 'index.html');
      if (!fs.existsSync(filePath)) return send(res, 500, 'index.html missing', 'text/plain; charset=utf-8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      if (req.method === 'HEAD') return res.end();
      return res.end(fs.readFileSync(filePath));
    }
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, 'OK', 'text/plain; charset=utf-8');

    if (req.method === 'POST' && url.pathname === '/api/analyze') {
      if (!GROQ_API_KEY) return send(res, 500, { error: 'GROQ_API_KEY is not configured in Render.' });
      if (!TAVILY_API_KEY) return send(res, 500, { error: 'TAVILY_API_KEY is not configured in Render.' });
      const input = await readJson(req);
      for (const field of ['company', 'homeMarket', 'targetMarket', 'industry']) {
        if (!clean(input[field], 200)) return send(res, 400, { error: `Please provide ${field}.` });
      }
      const budget = Number(input.budget);
      if (!Number.isFinite(budget) || budget < 0) return send(res, 400, { error: 'Please provide a valid non-negative budget.' });

      console.log(`Research request: ${input.homeMarket} → ${input.targetMarket} | ${input.industry}`);
      const research = await searchMarket(input);
      console.log(`Research completed: ${research.results.length} source results.`);
      if (!research.results.length && !research.answer) {
        return send(res, 502, { error: 'The research provider returned no usable results. Please try again.' });
      }

      const prompt = buildPrompt(input, research);
      let analysis = '';
      let lastEmptyReason = 'No text content was returned.';

      // Groq can occasionally return a successful HTTP response with an empty
      // message. Retry once automatically so users do not need to click twice.
      for (let attempt = 1; attempt <= 2; attempt++) {
        const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
          body: JSON.stringify({
            model: GROQ_MODEL,
            temperature: attempt === 1 ? 0.2 : 0.3,
            max_completion_tokens: 3600,
            include_reasoning: false,
            reasoning_effort: 'low',
            messages: [
              { role: 'system', content: 'You are an evidence-led international market-entry consultant. Be precise, transparent about uncertainty, and never invent facts or citations. Always return a complete text report in Markdown.' },
              { role: 'user', content: prompt }
            ]
          }),
          signal: AbortSignal.timeout(90000)
        });

        let data;
        try {
          data = await response.json();
        } catch {
          console.error(`Groq returned invalid JSON on attempt ${attempt}.`);
          if (attempt === 2) return send(res, 502, { error: 'The AI provider returned an unreadable response. Please try again.' });
          continue;
        }

        if (!response.ok) {
          const apiMessage = data.error?.message || 'The AI analysis request failed.';
          console.error('Groq API error:', data);

          // A TPM 429 is often temporary. Wait for the provider's suggested
          // interval (capped at 40 seconds), then retry once with the compact prompt.
          if (response.status === 429 && attempt === 1) {
            const retryMatch = apiMessage.match(/try again in ([0-9.]+)s/i);
            const retryAfterHeader = Number(response.headers.get('retry-after'));
            const waitSeconds = Math.min(40, Math.max(2,
              Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
                ? retryAfterHeader
                : retryMatch ? Math.ceil(Number(retryMatch[1])) : 20
            ));
            console.warn(`Groq rate limit reached. Retrying once in ${waitSeconds} seconds.`);
            await new Promise(resolve => setTimeout(resolve, waitSeconds * 1000));
            continue;
          }

          return send(res, response.status, {
            error: response.status === 429
              ? `Groq is temporarily rate-limited. Please wait a minute and try again. Details: ${apiMessage}`
              : apiMessage
          });
        }

        const message = data.choices?.[0]?.message;
        const rawContent = message?.content;
        console.log(`Groq completion: finish_reason=${data.choices?.[0]?.finish_reason || 'unknown'}; prompt_tokens=${data.usage?.prompt_tokens ?? 'n/a'}; completion_tokens=${data.usage?.completion_tokens ?? 'n/a'}`);
        analysis = typeof rawContent === 'string'
          ? rawContent.trim()
          : Array.isArray(rawContent)
            ? rawContent.map(part => typeof part === 'string' ? part : (part?.text || '')).join('\n').trim()
            : '';

        if (analysis) break;
        lastEmptyReason = `finish_reason=${data.choices?.[0]?.finish_reason || 'unknown'}`;
        console.warn(`Groq returned an empty report (attempt ${attempt}/2; ${lastEmptyReason}).`);
      }

      if (!analysis) {
        return send(res, 502, { error: `The AI provider returned no report text (finish_reason=${lastEmptyReason}). Check Render logs for the completion diagnostics, then retry.` });
      }
      console.log('NEXORA evidence-led report generated.');
      return send(res, 200, { success: true, analysis, sources: research.results.map(({title,url,content,publishedDate,sourceId}) => ({title,url,content,publishedDate,sourceId})), researchSummary: research.answer });
    }
    return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  } catch (error) {
    console.error('Server error:', error);
    return send(res, error.status || 500, { error: error.message || 'Internal server error.' });
  }
});

server.listen(PORT, () => {
  console.log(`NEXORA server listening on port ${PORT}`);
  console.log(`Groq model: ${GROQ_MODEL}`);
  console.log(`Tavily: ${TAVILY_API_KEY ? 'configured' : 'missing'}`);
});
