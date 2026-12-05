
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;

// API CONFIGURATION
const groqApiKey = process.env.GROQ_API_KEY;
const tavilyApiKey = process.env.TAVILY_API_KEY;
const model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';

function send(res, status, payload, contentType = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
}

// TAVILY WEB SEARCH
async function searchMarket(input) {
  const company = input.company || input.product || input.companyName || 'Business';
  const home = input.homeMarket || input.home_market || 'Home market';
  const target = input.targetMarket || input.target_market || 'Target market';
  const industry = input.industry || 'General industry';

  const query = `
    Current market-entry research for ${company},
    expanding from ${home} into ${target}.
    Industry: ${industry}.
    Find market size, consumer demand, competitors,
    pricing, distribution, regulations, import requirements,
    market trends and business opportunities.
    Prioritize recent and authoritative sources.
  `.replace(/\s+/g, ' ').trim();

  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${tavilyApiKey}`
    },
    body: JSON.stringify({
      query,
      search_depth: 'basic',
      topic: 'general',
      max_results: 8,
      include_answer: true,
      include_raw_content: false
    })
  });

  const data = await response.json();

  if (!response.ok) {
    console.error('Tavily API Error:', data);

    throw new Error(
      data.detail?.error ||
      data.error ||
      'Tavily market research failed.'
    );
  }

  return {
    answer: data.answer || '',
    results: (data.results || []).map(result => ({
      title: result.title,
      url: result.url,
      content: result.content,
      score: result.score
    }))
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    // HOMEPAGE
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      (url.pathname === '/' || url.pathname === '/index.html')
    ) {
      const filePath = path.join(__dirname, 'index.html');

      if (!fs.existsSync(filePath)) {
        return send(res, 500, 'index.html missing', 'text/plain; charset=utf-8');
      }

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8'
      });

      if (req.method === 'HEAD') return res.end();

      return res.end(fs.readFileSync(filePath));
    }

    // HEALTH CHECK
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, 'OK', 'text/plain; charset=utf-8');
    }

    // AI MARKET ANALYSIS
    if (req.method === 'POST' && url.pathname === '/api/analyze') {

      if (!groqApiKey) {
        return send(res, 500, {
          error: 'GROQ_API_KEY is not configured in Render.'
        });
      }

      if (!tavilyApiKey) {
        return send(res, 500, {
          error: 'TAVILY_API_KEY is not configured in Render.'
        });
      }

      // READ REQUEST BODY
      let body = '';

      for await (const chunk of req) {
        body += chunk.toString();

        if (body.length > 1_000_000) {
          return send(res, 413, {
            error: 'Request body is too large.'
          });
        }
      }

      let input;

      try {
        input = JSON.parse(body);
      } catch {
        return send(res, 400, {
          error: 'Invalid JSON request.'
        });
      }

      // STEP 1: SEARCH REAL MARKET INFORMATION
      console.log('Starting Tavily market research...');

      let marketResearch;

      try {
        marketResearch = await searchMarket(input);
        console.log(
          `Tavily research completed: ${marketResearch.results.length} sources found.`
        );
      } catch (error) {
        console.error('Market Research Error:', error);

        return send(res, 502, {
          error: 'Unable to retrieve market research.',
          details: error.message
        });
      }

      // STEP 2: PREPARE GROQ PROMPT
      const prompt = `
You are a senior international market-entry consultant.

Analyze the following business information:

${JSON.stringify(input, null, 2)}

REAL-TIME WEB RESEARCH FROM TAVILY:

${JSON.stringify(marketResearch, null, 2)}

Prepare a professional international market-entry assessment covering:

1. Executive recommendation
2. Target market attractiveness
3. Customer and demand considerations
4. Competitor landscape
5. Pricing strategy
6. Distribution strategy
7. Localization recommendations
8. Regulatory and operational risks
9. Recommended market-entry mode
10. Practical 90-day action plan

RESEARCH AND ACCURACY RULES:

- Use Tavily research results as supporting evidence.
- Cite relevant sources using clickable Markdown links.
- Distinguish verified information from assumptions.
- Never invent statistics, sources, URLs or citations.
- If information is unavailable, clearly state this.
- Prioritize recent and authoritative information.
- Explain the reasoning behind recommendations.
- Highlight major commercial risks.
- Provide actionable recommendations.

FORMATTING:

- Use clear professional headings.
- Use bullet points and tables where appropriate.
- Include source links alongside relevant claims.
- Make the report detailed, structured and suitable
  for a business consulting presentation.
`;

      // STEP 3: SEND RESEARCH TO GROQ AI
      console.log('Sending research to Groq AI...');

      const response = await fetch(
        'https://api.groq.com/openai/v1/chat/completions',
        {
          method: 'POST',

          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${groqApiKey}`
          },

          body: JSON.stringify({
            model,
            temperature: 0.3,
            messages: [
              {
                role: 'system',
                content:
                  'You are a senior international market-entry strategy consultant. Produce evidence-based, commercially realistic analysis.'
              },
              {
                role: 'user',
                content: prompt
              }
            ]
          })
        }
      );

      const data = await response.json();

      // HANDLE GROQ ERRORS
      if (!response.ok) {
        console.error('Groq API Error:', data);

        return send(res, response.status, {
          error: data.error?.message || 'Groq AI request failed.'
        });
      }

      // STEP 4: EXTRACT ANALYSIS
      const analysis =
        data.choices?.[0]?.message?.content ||
        'No analysis generated.';

      console.log('Expansion Intelligence analysis generated successfully.');

      return send(res, 200, {
        success: true,
        analysis,
        sources: marketResearch.results
      });
    }

    // UNKNOWN ROUTE
    return send(res, 404, 'Not found', 'text/plain; charset=utf-8');

  } catch (error) {
    console.error('Server Error:', error);

    return send(res, 500, {
      error: error.message || 'Internal server error.'
    });
  }
});

// START SERVER
server.listen(PORT, () => {
  console.log(`Expansion Intelligence running on port ${PORT}`);
  console.log('AI Provider: Groq');
  console.log(`AI Model: ${model}`);
  console.log(`Tavily Search: ${tavilyApiKey ? 'Configured' : 'Missing'}`);
});
