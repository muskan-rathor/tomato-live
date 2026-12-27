const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object, description = 'OK') => ({ description, content: { 'application/json': { schema } } });
const str = { type: 'string' };
const num = { type: 'number' };
const int = { type: 'integer' };
const obj = (properties: object, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const body = (schema: object) => ({ required: true, content: { 'application/json': { schema } } });
const path = (...names: string[]) => names.map((name) => ({ name, in: 'path', required: true, schema: str }));
const ERRORS: Record<number, string> = {
  400: 'Validation failed', 401: 'Missing or invalid credentials', 403: 'Not allowed', 404: 'Not found', 409: 'Conflict with current state',
  422: 'Amount mismatch', 429: 'Rate limited',
};
const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, json(ref('Error'), ERRORS[c])]));

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API', version: '1.0.0',
    description: 'Order dispatch and live tracking. Send `Authorization: Bearer <token>`. Money is in rupees.\n\nFlow: place order, pay (webhook), restaurant ACCEPTED then READY, a rider gets an offer and accepts, rider PICKED_UP then DELIVERED.',
  },
  servers: [{ url: '/' }],
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: obj({ error: obj({ code: { ...str, example: 'ILLEGAL_TRANSITION' }, message: str, details: {}, request_id: str }) }),
      Point: obj({ lat: { ...num, example: 12.9716 }, lng: { ...num, example: 77.5946 } }, ['lat', 'lng']),
      Auth: obj({ id: str, role: str, token: str }),
      Order: obj({
        id: str, status: { ...str, enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, total: num,
        payment_status: { ...str, enum: ['PENDING', 'PAID', 'REFUND_DUE'] }, customer_id: str, restaurant_id: str,
        rider_id: { ...str, nullable: true }, eta_seconds: { ...int, nullable: true }, promised_at: { ...str, format: 'date-time' },
      }),
    },
  },
  paths: {
    '/api/auth/register': { post: { tags: ['Auth'], security: [], summary: 'Create a customer, restaurant or rider account',
      requestBody: body(obj({ role: { ...str, enum: ['customer', 'restaurant', 'rider'] }, name: str, email: str, password: str, lat: num, lng: num, capacity: int }, ['role', 'name', 'email', 'password'])),
      responses: { 201: json(ref('Auth')), ...errors(400, 409, 429) } } },
    '/api/auth/login': { post: { tags: ['Auth'], security: [], summary: 'Log in',
      requestBody: body(obj({ email: { ...str, example: 'customer@tomato.test' }, password: str }, ['email', 'password'])),
      responses: { 200: json(ref('Auth')), ...errors(400, 401, 429) } } },
    '/api/orders': {
      post: { tags: ['Orders'], summary: 'Place an order (customer)',
        description: 'Same key and body returns the first order with 200. Same key and a different body returns 409.',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: str }],
        requestBody: body(obj({
          restaurant_id: str,
          items: { type: 'array', minItems: 1, items: obj({ name: { ...str, example: 'Paneer roll' }, qty: { ...int, example: 2, default: 1 }, price: { ...num, example: 120, default: 100 } }, ['name']) },
          drop: { allOf: [ref('Point')], description: "Defaults to the customer's saved address" },
        }, ['restaurant_id', 'items'])),
        responses: { 201: json(ref('Order'), 'Created'), 200: json(ref('Order'), 'Replayed'), ...errors(400, 401, 403, 404, 409, 429) } },
      get: { tags: ['Orders'], summary: 'My latest orders', responses: { 200: json(obj({ orders: { type: 'array', items: ref('Order') } })), ...errors(401) } },
    },
    '/api/orders/{id}': { get: { tags: ['Orders'], summary: 'Order with rider position and ETA', parameters: path('id'), responses: { 200: json(ref('Order')), ...errors(401, 403, 404) } } },
    '/api/orders/{id}/status': { post: { tags: ['Orders'], summary: 'Move the order through its state machine', parameters: path('id'),
      description: 'Restaurant: ACCEPTED (after payment), READY. Assigned rider: PICKED_UP, DELIVERED. CANCELLED: customer until READY, restaurant until PICKED_UP.',
      requestBody: body(obj({ status: { ...str, enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }, ['status'])),
      responses: { 200: json(ref('Order')), ...errors(400, 401, 403, 404, 409) } } },
    '/api/orders/{id}/track': { get: { tags: ['Tracking'], summary: 'Live status, rider location and ETA (SSE)',
      description: 'Events `status`, `location` and `eta`, each with JSON data: type, order_id, status, rider {id, online, lat, lng}, eta_seconds, eta_minutes, at. The stream ends after DELIVERED or CANCELLED.',
      parameters: [...path('id'), { name: 'token', in: 'query', schema: str, description: 'For browser EventSource, which cannot send headers' }],
      responses: { 200: { description: 'Event stream', content: { 'text/event-stream': { schema: str } } }, ...errors(401, 403, 404) } } },
    '/api/orders/{id}/pay': { post: { tags: ['Payments'], summary: 'Mock provider: pay for my order (needs MOCK_PAYMENTS_ENABLED)', parameters: path('id'), responses: { 200: json(ref('Order')), ...errors(401, 403, 404) } } },
    '/api/orders/{id}/redispatch': { post: { tags: ['Ops'], summary: 'Restart the rider search (admin)', parameters: path('id'), responses: { 202: { description: 'Queued' }, ...errors(403, 404, 409) } } },
    '/api/payments/webhook': { post: { tags: ['Payments'], security: [], summary: 'Signed payment events',
      description: 'v1 is hex HMAC-SHA256(secret, "<t>.<raw body>"). Timestamps older than 5 minutes are rejected. A repeated event id returns 200 with duplicate: true and changes nothing.',
      parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: str, example: 't=1766000000,v1=<hex>' }],
      requestBody: body(obj({ id: str, type: { ...str, example: 'payment.succeeded' }, data: obj({ order_id: str, amount: num }, ['order_id', 'amount']) }, ['id', 'type', 'data'])),
      responses: { 200: json(obj({ received: { type: 'boolean' }, result: str, duplicate: { type: 'boolean' } })), ...errors(400, 401, 404, 422) } } },
    '/api/riders/{id}': { get: { tags: ['Riders'], summary: 'Load, capacity, online state and position', parameters: path('id'), responses: { 200: json(obj({ id: str, capacity: int, load: int, online: { type: 'boolean' }, last_seen: str, location: ref('Point') })), ...errors(401, 403, 404) } } },
    '/api/riders/{id}/location': { post: { tags: ['Riders'], summary: 'Location ping, every 5 seconds', description: 'A rider silent for 60 seconds is offline.', parameters: path('id'), requestBody: body(ref('Point')), responses: { 200: json(obj({ ok: { type: 'boolean' }, online: { type: 'boolean' } })), ...errors(400, 401, 403, 429) } } },
    '/api/riders/nearby': { get: { tags: ['Riders'], summary: 'Online riders, nearest first (admin, restaurant)', parameters: ['lat', 'lng', 'radius_km'].map((name) => ({ name, in: 'query', required: name !== 'radius_km', schema: num })), responses: { 200: json(obj({ riders: { type: 'array', items: obj({ id: str, distance_m: int }) } })), ...errors(400, 401, 403) } } },
    '/api/riders/{id}/offers': { get: { tags: ['Dispatch'], summary: 'Open offers of this rider', parameters: path('id'), responses: { 200: json(obj({ offers: { type: 'array', items: obj({ offer_id: str, order_id: str, distance_m: int, reason: { ...str, enum: ['NEAREST', 'BATCH'] }, surge: { type: 'boolean' }, expires_at: str }) } })), ...errors(401, 403) } } },
    '/api/riders/{id}/offers/{offerId}/accept': { post: { tags: ['Dispatch'], summary: 'Accept within 30 seconds', description: 'After that: 409 OFFER_EXPIRED.', parameters: path('id', 'offerId'), responses: { 200: json(obj({ offer_id: str, order_id: str, accepted: { type: 'boolean' }, order: ref('Order') })), ...errors(401, 403, 404, 409) } } },
    '/api/riders/{id}/offers/{offerId}/decline': { post: { tags: ['Dispatch'], summary: 'Decline, the next rider is asked at once', parameters: path('id', 'offerId'), responses: { 200: { description: 'Declined' }, ...errors(401, 403, 404, 409) } } },
    '/api/support/ask': { post: { tags: ['Support'], summary: 'Ask about an order (20 per minute)',
      requestBody: body(obj({ question: { ...str, example: 'Why is my order late?' }, order_id: { ...str, description: 'Defaults to your newest open order' } }, ['question'])),
      responses: { 200: json(obj({ answer: str, order_id: str, status: str, eta_minutes: int, delay: {}, tool_calls: { type: 'array', items: {} }, source: { ...str, enum: ['model', 'template'] } })), ...errors(400, 401, 403, 404, 429) } } },
    '/api/ops/delays': { get: { tags: ['Ops'], summary: 'Late orders with classified reasons (admin)', responses: { 200: { description: 'OK' }, ...errors(401, 403) } } },
    '/api/ops/overview': { get: { tags: ['Ops'], summary: 'Order counts, queue depth, riders online (admin)', responses: { 200: { description: 'OK' }, ...errors(401, 403) } } },
    '/api/eval/actors': { post: { tags: ['Eval'], security: [], summary: 'Create test actors (needs EVAL_HOOKS_ENABLED)', requestBody: body(obj({ riders: int, restaurants: int, customers: int, near: ref('Point'), rider_capacity: { ...int, default: 2 } })), responses: { 201: { description: 'Ids and tokens' }, ...errors(400, 404) } } },
  },
};
