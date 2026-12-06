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
  const query = [
    `Current ${target} market-entry research for ${company}`,
    `originating in ${home}; sector and subsector: ${industry}`,
    'Find current market demand, customer preferences, market size where available, local competitors, price positioning, distribution channels, import duties, product standards, licensing and regulatory requirements.',
    'Prioritize official government, trade-promotion, regulator, industry-association and reputable research sources. Include recent information and source URLs.',
    `Expansion budget context: approximately ${budget} ${currency}.`
  ].join(' ');

  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${TAVILY_API_KEY}`
    },
    body: JSON.stringify({
      query,
      search_depth: 'basic',
      topic: 'general',
      max_results: 8,
      include_answer: true,
      include_raw_content: false
    }),
    signal: AbortSignal.timeout(45000)
  });
  const data = await response.json();
  if (!response.ok) {
    console.error('Tavily API error:', data);
    throw new Error(data.detail?.error || data.error || 'Market research search failed.');
  }
  return {
    answer: data.answer || '',
    results: (data.results || []).map(item => ({
      title: clean(item.title || 'Research source', 240),
      url: item.url,
      content: clean(item.content || '', 900),
      publishedDate: clean(item.published_date || item.publishedDate || '', 40),
      score: item.score
    })).filter(item => typeof item.url === 'string' && /^https?:\/\//i.test(item.url))
  };
}

function buildPrompt(input, research) {
  // Keep the model input compact: Groq TPM limits count both prompt and completion tokens.
  const compactResearch = {
    answer: clean(research.answer || '', 900),
    results: (research.results || []).slice(0, 5).map(item => ({
      title: clean(item.title, 140),
      url: item.url,
      content: clean(item.content, 650),
      publishedDate: clean(item.publishedDate, 30)
    }))
  };
  return `You are a careful international market-entry consultant preparing a concise, evidence-led decision-support report for a business owner.

SCENARIO
Company/product: ${clean(input.company, 160)}
Home market: ${clean(input.homeMarket, 100)}
Target market: ${clean(input.targetMarket, 100)}
Industry and subsector: ${clean(input.industry, 180)}
Indicative expansion budget: ${Number(input.budget) || 0} ${clean(input.budgetCurrency || 'EUR', 8)}

RETRIEVED WEB RESEARCH
${JSON.stringify(compactResearch)}

Prepare a concise market-entry assessment specifically for this exact scenario. Aim for 1,200–1,600 words maximum. Do not reuse generic country rankings or assume that another country's market characteristics apply. Do not insert placeholders such as [Client Name], [Date], or invented client details. Refer to the business as the company/product named above. Do not invent a report date.

Required sections:
1. Executive recommendation: enter, test cautiously, defer, or reject, with reasons.
2. Target-market demand and customer fit for this specific product category.
3. Competitor and positioning landscape; name competitors only when supported by the research.
4. Pricing and willingness-to-pay considerations; do not invent prices.
5. Distribution and market-entry options suitable for the stated budget.
6. Localization requirements, including language, product adaptation and marketing.
7. Regulatory, import, labelling, tax and operational risks; distinguish confirmed requirements from items needing verification.
8. Budget feasibility: explain what the stated budget could plausibly cover, without inventing precise costs.
9. A practical 30/60/90-day validation plan.
10. Key unanswered questions and a final go/no-go checklist.
11. Indicative budget allocation: provide percentage ranges or qualitative priorities only when justified by the scenario; do not invent local supplier quotes or exact costs.
12. Evidence register: distinguish sourced facts, consultant interpretation and assumptions; point out material gaps.

EVIDENCE RULES
- Make the target market and subsector central to every section.
- Use only facts supported by the retrieved research. Never fabricate market sizes, growth rates, market shares, competitor data, laws, prices, dates or citations.
- Cite claims with Markdown links using only URLs supplied in the research results.
- Clearly label assumptions, directional observations and information that could not be verified.
- Never describe a source as official or authoritative unless its publisher/domain supports that description.
- Use publication dates only when supplied in the retrieved research; otherwise say the date is not available.
- Do not claim that a source verifies a statement unless its retrieved content actually supports that statement.
- If the research is thin or irrelevant, say so plainly and recommend specific validation steps.
- Do not produce an arbitrary numerical attractiveness score or claim that this is a statistically validated ranking.
- Keep the analysis commercially practical, balanced and suitable for a consulting report.`;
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
            max_completion_tokens: 6000,
            // GPT-OSS may place internal reasoning in a separate field.
            // Disable it so the API returns the user-facing report in content.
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
        analysis = typeof rawContent === 'string'
          ? rawContent.trim()
          : Array.isArray(rawContent)
            ? rawContent.map(part => typeof part === 'string' ? part : (part?.text || '')).join('\n').trim()
            : '';

        if (analysis) break;
        lastEmptyReason = `finish_reason=${data.choices?.[0]?.finish_reason || 'unknown'}, reasoning_chars=${String(message?.reasoning || '').length}`;
        console.warn(`Groq returned an empty report (attempt ${attempt}/2; ${lastEmptyReason}).`);
      }

      if (!analysis) {
        return send(res, 502, { error: 'The AI provider returned an empty report after an automatic retry. Please try again shortly.' });
      }
      console.log('NEXORA evidence-led report generated.');
      return send(res, 200, { success: true, analysis, sources: research.results, researchSummary: research.answer });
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
