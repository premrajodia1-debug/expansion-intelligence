
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;

// GROQ CONFIGURATION
const apiKey = process.env.GROQ_API_KEY;
const model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';

function send(res, status, payload, contentType = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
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

      if (req.method === 'HEAD') {
        return res.end();
      }

      return res.end(fs.readFileSync(filePath));
    }

    // HEALTH CHECK
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, 'OK', 'text/plain; charset=utf-8');
    }

    // AI MARKET ANALYSIS
    if (req.method === 'POST' && url.pathname === '/api/analyze') {

      if (!apiKey) {
        return send(res, 500, {
          error: 'GROQ_API_KEY is not configured in Render.'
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

      const prompt = `
You are a senior international market-entry consultant.

Analyze the following business and market-entry information:

${JSON.stringify(input, null, 2)}

Provide a structured, professional market-entry assessment covering:

1. Executive recommendation
2. Target market attractiveness
3. Customer and demand considerations
4. Competitor landscape
5. Pricing strategy
6. Distribution strategy
7. Localization recommendations
8. Regulatory and operational risks
9. Recommended market-entry mode
10. A practical 90-day action plan

IMPORTANT INSTRUCTIONS:

- Be specific, clear, realistic and professional.
- Clearly distinguish assumptions from verified facts.
- Do not invent live statistics, sources or citations.
- Explain the reasoning behind recommendations.
- Highlight major commercial risks.
- Provide actionable recommendations.
- Use clear headings and bullet points.
`;

      // CALL GROQ API
      const response = await fetch(
        'https://api.groq.com/openai/v1/chat/completions',
        {
          method: 'POST',

          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          },

          body: JSON.stringify({
            model: model,
            messages: [
              {
                role: 'system',
                content: 'You are a senior international market-entry strategy consultant.'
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

      // EXTRACT AI ANALYSIS
      const analysis =
        data.choices?.[0]?.message?.content ||
        'No analysis generated.';

      console.log('Groq AI analysis generated successfully.');

      return send(res, 200, {
        success: true,
        analysis: analysis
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
  console.log(`AI Provider: Groq`);
  console.log(`AI Model: ${model}`);
});
