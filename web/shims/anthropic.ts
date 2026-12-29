// The browser build never calls the API directly, so it only needs the SDK's
// error classes to exist for `instanceof` checks.
class APIError extends Error {
  status?: number;
}
export default class Anthropic {
  static APIError = APIError;
  static AuthenticationError = class extends APIError {};
  static PermissionDeniedError = class extends APIError {};
  static NotFoundError = class extends APIError {};
  static RateLimitError = class extends APIError {};
  static BadRequestError = class extends APIError {};
  static InternalServerError = class extends APIError {};
  static APIConnectionError = class extends APIError {};
}
