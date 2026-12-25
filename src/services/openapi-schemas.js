export const integerMoney = {
  type: 'integer',
  minimum: 0,
  description: 'Integer micro-dollars (1 USD = 1,000,000).'
};
const short = description => ({
  type: ['string', 'null'],
  maxLength: 256,
  ...(description ? { description } : {})
});
const epochMs = { type: ['integer', 'null'], description: 'Milliseconds since the Unix epoch.' };
export const schemas = {
  OneShot: {
    type: 'object',
    required: ['at'],
    additionalProperties: false,
    properties: {
      at: {
        type: 'string',
        format: 'date-time',
        description: 'Explicit UTC instant ending in Z, future and within 30 days.'
      },
      input: {
        type: 'object',
        maxProperties: 32,
        additionalProperties: { type: 'string', maxLength: 2048 },
        description: 'At most 8 KiB total encoded JSON; not returned by metadata reads.'
      },
      definition_hash: {
        type: 'string',
        description: 'Required when applying: copy definition_hash from the reviewed dry-run quote.'
      },
      execution_limit_microdollars: {
        ...integerMoney,
        description:
          'Required when applying: explicit ceiling from the reviewed execution_quote_microdollars. ' +
          'An increased price or changed definition is refused before charging.'
      }
    }
  },
  Error: {
    type: 'object',
    required: ['error', 'code'],
    properties: {
      error: { type: 'string' },
      code: { type: 'string' },
      cost_microdollars: integerMoney,
      balance_microdollars: integerMoney,
      required_microdollars: {
        ...integerMoney,
        description: 'Full operation price; needed_microdollars is the additional funding shortfall.'
      },
      needed_microdollars: integerMoney,
      topup_url: {
        type: 'string',
        format: 'uri',
        description: 'Where to add money and cronly allowance: tally, the shared ledger.'
      },
      deposit_url: { type: 'string', format: 'uri', description: 'Alias of topup_url.' }
    }
  },
  Value: { type: 'object', required: ['value'], properties: { value: { type: 'string', maxLength: 8192 } } },
  Job: {
    type: 'object',
    required: ['action', 'cron'],
    properties: {
      creator_key_id: {
        type: ['string', 'null'],
        readOnly: true,
        description:
          'Authorizing credential for unattended runs; null records explicit account authority. ' +
          'A missing field is an unclassified legacy job whose unattended work pauses until adoption or a fresh ' +
          'scoped save. Only an account session can adopt.'
      },
      action: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' },
      cron: { type: ['string', 'null'] },
      timezone: { type: 'string', default: 'UTC' },
      overlap: { enum: ['skip', 'allow'] },
      missed: { enum: ['skip', 'run_once'] },
      enabled: { type: 'boolean' },
      retries: { type: 'integer', minimum: 0, maximum: 3 },
      budget: { type: 'object', properties: { day: integerMoney, month: integerMoney } }
    }
  },
  Action: {
    type: 'object',
    properties: {
      type: { enum: ['http', 'javascript', 'ai', 'agent_session', 'github', 'microsoft', 'google'] },
      operation: {
        type: 'string',
        description:
          'github/microsoft/google: an operation from the vendor table (e.g. create_issue, send_mail, ' +
          'append_sheet_row) or request (method, path, body); runs through ' +
          "devicebasedauth.org's proxy with the job's credential (audience github.com, graph.microsoft.com or " +
          'googleapis.com)'
      },
      params: {
        type: 'object',
        description:
          "github/microsoft/google: the operation's parameters; may use {{var.*}}, run built-ins and {{input.*}}, never secrets"
      },
      path: {
        type: 'string',
        maxLength: 1024,
        description: 'github/microsoft/google request: the vendor API path under the proxy'
      },
      provider: {
        enum: ['anthropic', 'openai', 'google'],
        description:
          "ai: the model family, called through devicebasedauth.org's broker with the job's credential and paid by " +
          "the owner's provider link; agent_session: anthropic only"
      },
      agent: {
        type: 'string',
        pattern: '^agent_[A-Za-z0-9]{1,100}$',
        description:
          "agent_session: one of the owner's Claude Managed Agents (the job grant names it as claude-agents/<id>)"
      },
      mode: {
        enum: ['start', 'result'],
        default: 'start',
        description:
          'agent_session: start a session, or (result) finish one another run started with wait: false, named by ' +
          'the run input (a Subetha delivery of an Anthropic session webhook, or session_id)'
      },
      agent_version: { type: 'integer', minimum: 1 },
      environment_id: { type: 'string', pattern: '^env_[A-Za-z0-9]{1,100}$' },
      outcome_rubric: {
        type: 'string',
        maxLength: 16384,
        description: 'agent_session: makes the prompt an outcome graded against this rubric'
      },
      budget_cents: {
        type: 'integer',
        minimum: 1,
        maximum: 100000,
        description: "agent_session: the session's spend cap at Anthropic"
      },
      wait: {
        type: 'boolean',
        default: true,
        description:
          'agent_session: wait (within timeout_seconds, 5–60, default 60) for the session to stop and return its final message'
      },
      model: { type: 'string', maxLength: 100 },
      prompt: {
        type: 'string',
        maxLength: 32768,
        description:
          'ai: may use {{var.*}} and run built-ins, never secrets or input; the run input is sent separately as data'
      },
      system: { type: 'string', maxLength: 8192 },
      max_tokens: { type: 'integer', minimum: 1, maximum: 8192, default: 1024 },
      output_schema: {
        type: 'object',
        description: 'ai: JSON Schema (type object) the output must match; the run fails otherwise'
      },
      link: { type: 'string', pattern: '^lnk_[0-9A-Z]{16}$' },
      url: { type: 'string' },
      method: { enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] },
      headers: { type: 'object', additionalProperties: { type: 'string' } },
      body: { type: 'string' },
      timeout_seconds: {
        type: 'integer',
        minimum: 1,
        maximum: 60,
        description: 'http: 1–30 (default 10); ai: 1–60 (default 30); agent_session: 5–60 (default 60)'
      },
      follow_redirects: { type: 'boolean' },
      source: { type: 'string', maxLength: 262144 },
      cpu_ms: { type: 'integer', minimum: 10, maximum: 30000 },
      subrequests: { type: 'integer', minimum: 0, maximum: 50 }
    }
  },
  Config: {
    type: 'object',
    properties: {
      variables: { type: 'object', additionalProperties: { type: 'string' } },
      secrets: { type: 'object', description: 'Metadata only; set secret values with the write-only endpoint.' },
      actions: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Action' } },
      jobs: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Job' } }
    }
  },
  ProseAccess: {
    type: 'object',
    required: ['budget_usd_per_month'],
    additionalProperties: false,
    properties: {
      budget_usd_per_month: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: 100,
        description:
          'What prose may spend through devicebasedauth.org each month (its broker fee, and tokens when the balance pays).'
      },
      payers: {
        type: 'array',
        minItems: 1,
        maxItems: 3,
        uniqueItems: true,
        items: { enum: ['link', 'linked', 'balance'] },
        description: 'Who pays the model, in order of preference; default: your own provider link.'
      },
      lifetime_seconds: { type: 'integer', minimum: 3600, maximum: 2592000, default: 2592000 }
    }
  },
  JobAccess: {
    type: 'object',
    required: ['access'],
    additionalProperties: false,
    properties: {
      access: {
        type: 'object',
        required: ['aud', 'grants'],
        properties: {
          aud: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            uniqueItems: true,
            items: { type: 'string', maxLength: 253 },
            description:
              'Sites registered at devicebasedauth.org, such as hashbin.org or tasks.example.com. Each needs a different ' +
              'action namespace. cronly.org and tally.devicebasedauth.org are refused.'
          },
          grants: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: {
              type: 'object',
              description:
                'One grant per audience, explicit actions and finite limits.spend_usd_per_month; approval may only ' +
                'narrow it. On devicebasedauth.org only dba:models:invoke, with models as resources ' +
                '(claude/claude-haiku-*), for ai actions.'
            }
          },
          lifetime_seconds: { type: 'integer', minimum: 3600, maximum: 2592000, default: 2592000 }
        }
      }
    }
  },
  DbaLinkFinish: {
    type: 'object',
    required: ['code', 'state'],
    properties: {
      code: {
        type: 'string',
        maxLength: 2048,
        description: 'Authorization code from the devicebasedauth.org redirect.'
      },
      state: { type: 'string', maxLength: 256 }
    },
    additionalProperties: false
  },
  // GET /api/runs/:id → result (src/services/run-result.js): bounded, so viewers need nothing else.
  RunResult: {
    type: 'object',
    required: ['id', 'job', 'status', 'output'],
    properties: {
      id: short(),
      job: short(),
      status: { enum: ['queued', 'running', 'success', 'failure', 'expired'] },
      trigger: { enum: ['manual', 'schedule', 'webhook', 'once'] },
      created_at: epochMs,
      scheduled_at: { type: ['string', 'null'], format: 'date-time' },
      finished_at: epochMs,
      duration_ms: { type: ['integer', 'null'] },
      cost_microdollars: { ...integerMoney, type: ['integer', 'null'] },
      http_status: { type: ['integer', 'null'] },
      error: short(),
      error_code: { type: ['string', 'null'], maxLength: 64 },
      reason: short(),
      output: {
        type: ['object', 'null'],
        description: 'Null until the action produced something. Untrusted text: render it as text.',
        properties: {
          type: { enum: ['http', 'javascript', 'ai', 'agent_session', 'provider'] },
          text: {
            type: 'string',
            maxLength: 8192,
            description: 'Response body (HTTP) or return value (JavaScript), secrets redacted.'
          },
          content_type: short('The HTTP response Content-Type; null for JavaScript.'),
          truncated: { type: 'boolean', description: 'Some output was left out.' },
          console: { type: 'string', maxLength: 8192, description: 'JavaScript console output.' }
        }
      }
    }
  },
  Response: {
    type: 'object',
    properties: {
      cost_microdollars: integerMoney,
      balance_microdollars: integerMoney,
      quote_microdollars: integerMoney,
      price_microdollars: integerMoney,
      operation: { type: 'string' },
      sufficient: { type: 'boolean' }
    }
  }
};
