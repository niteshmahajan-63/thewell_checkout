/**
 * Allowed CORS origins, read from the CORS_ORIGINS env var (comma-separated).
 * Example: CORS_ORIGINS=https://dev-checkout.thewell.solutions,http://localhost:8080
 * If CORS_ORIGINS is not set, the defaults below are used.
 */
const DEFAULT_ORIGINS = [
	'http://localhost:8080',
	'https://checkout.thewell.solutions',
];

export function getCorsOrigins(): string[] {
	const raw = process.env.CORS_ORIGINS;
	if (!raw || !raw.trim()) {
		return DEFAULT_ORIGINS;
	}
	return raw
		.split(',')
		.map((o) => o.trim().replace(/\/+$/, ''))
		.filter(Boolean);
}

/**
 * Origin checker that reads the env var on every request. Decorators (e.g.
 * @WebSocketGateway) run before ConfigModule loads .env, so a static array
 * there would miss CORS_ORIGINS.
 */
export function corsOriginChecker(
	origin: string | undefined,
	callback: (err: Error | null, allow?: boolean) => void,
): void {
	// Non-browser clients (curl, server-to-server) send no Origin header
	if (!origin) {
		return callback(null, true);
	}
	callback(null, getCorsOrigins().includes(origin));
}
