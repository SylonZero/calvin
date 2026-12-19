/**
 * Pattern cards, in our own words, each linking to its source. Detection only
 * suggests; accepting a card drafts a change for confirmation and records the
 * decision as a design note on the asset.
 */
export const PATTERNS = [
  {
    id: 'strangler-fig',
    name: 'Strangler fig migration',
    source: 'Martin Fowler — https://martinfowler.com/bliki/StranglerFigApplication.html',
    when: 'Replacing a live capability while the old one still serves traffic.',
    watchFor: ['a versioned entry point or proxy in front of the old path', 'a sunset window for the old behaviour', 'a plan to delete the old path'],
  },
  {
    id: 'feature-flag',
    name: 'Feature flag / release toggle',
    source: 'Martin Fowler — https://martinfowler.com/articles/feature-toggles.html',
    when: 'Shipping incomplete or risky behaviour behind a switch that can be turned off.',
    watchFor: ['a named flag and its default', 'an owner and removal date for the flag', 'how the off-path is tested'],
  },
  {
    id: 'outbox',
    name: 'Transactional outbox',
    source: 'microservices.io — https://microservices.io/patterns/data/transactional-outbox.html',
    when: 'Writing to a database and publishing an event that must not be lost or duplicated.',
    watchFor: ['an outbox table written in the same transaction', 'an idempotent consumer', 'retry and dead-letter handling'],
  },
  {
    id: 'idempotency-key',
    name: 'Idempotency key',
    source: 'Stripe API docs — https://docs.stripe.com/api/idempotent_requests',
    when: 'A client may retry a write after a timeout or network error.',
    watchFor: ['a caller-supplied key on create requests', 'stored result per key with an expiry', 'conflict response for a reused key with different payload'],
  },
  {
    id: 'bff',
    name: 'Backend for frontend',
    source: 'Microsoft Azure Architecture Center — https://learn.microsoft.com/azure/architecture/patterns/backends-for-frontends',
    when: 'Several clients need different shapes of the same data.',
    watchFor: ['one adapter per client type', 'aggregation owned by the adapter', 'no business rules duplicated in clients'],
  },
  {
    id: 'circuit-breaker',
    name: 'Circuit breaker',
    source: 'Martin Fowler — https://martinfowler.com/bliki/CircuitBreaker.html',
    when: 'Calling a dependency that can be slow or fail for a while.',
    watchFor: ['a failure threshold and open state', 'a half-open probe', 'a sensible fallback while open'],
  },
  {
    id: 'cqrs-read-model',
    name: 'Read model projection',
    source: 'Martin Fowler — https://martinfowler.com/bliki/CQRS.html',
    when: 'Reads are slow or shaped very differently from writes.',
    watchFor: ['a projection with a rebuild path', 'how stale it may be', 'the source of truth stays the write model'],
  },
  {
    id: 'rate-limit-token-bucket',
    name: 'Token bucket rate limiting',
    source: 'Stripe engineering — https://stripe.com/blog/rate-limiters',
    when: 'Protecting an endpoint from bursts while allowing steady traffic.',
    watchFor: ['bucket size and refill rate', 'per-key or per-tenant scoping', 'a clear 429 response with retry hints'],
  },
]

export function suggestPatterns(text) {
  const t = String(text || '').toLowerCase()
  const hits = PATTERNS.filter((p) => p.watchFor.some((w) => w.split(/\s+/).some((word) => word.length > 4 && t.includes(word.toLowerCase()))))
  return (hits.length ? hits : PATTERNS.slice(0, 2)).slice(0, 2)
}
