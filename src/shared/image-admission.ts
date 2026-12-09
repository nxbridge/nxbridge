export interface ImageAdmissionRejection {
  status: 400 | 415 | 422;
}


export function imageAdmissionRejection(status: unknown, message: unknown): ImageAdmissionRejection | undefined {
  if ((status === 400 || status === 415 || status === 422) && typeof message === 'string'
    && /\b(?:input[_ -]?image|images?|image_url|vision)\b/i.test(message)
    && /\b(?:unsupported|not supported|does not support|invalid|malformed|cannot|unrecognized|must be)\b/i.test(message)) return {status};
}
