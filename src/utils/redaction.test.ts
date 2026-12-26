import { describe, expect, it } from 'vitest';
import { redactBody, redactHeaders, redactUrl } from './redaction';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghijklmnop';

describe('redactBody', () => {
  it('redacts sensitive JSON fields and keeps the rest', () => {
    const body = redactBody(JSON.stringify({ user: 'ann', password: 'hunter2', nested: { apiKey: 'k1' } }));
    expect(JSON.parse(body!)).toEqual({
      user: 'ann',
      password: '[REDACTED]',
      nested: { apiKey: '[REDACTED]' },
    });
  });

  it('redacts JSON bodies that are over the size limit', () => {
    const body = redactBody(JSON.stringify({ password: 'hunter2', pad: 'x'.repeat(5000) }), 1000)!;
    expect(body).not.toContain('hunter2');
    expect(body).toContain('[TRUNCATED');
    expect(body.length).toBeLessThan(1100);
  });

  it('redacts a token that the size limit would cut in half', () => {
    const body = redactBody(`${'x'.repeat(980)} ${JWT}`, 1000)!;
    expect(body).not.toContain('eyJ');
  });

  it('redacts form-encoded bodies', () => {
    expect(redactBody('username=ann&password=hunter2&remember=1')).toBe(
      'username=ann&password=[REDACTED]&remember=1'
    );
    expect(redactBody('password=hunter2')).toBe('password=[REDACTED]');
    expect(redactBody('user%5Bpassword%5D=hunter2&user[pwd]=hunter3')).not.toMatch(/hunter/);
  });

  it('redacts multipart form fields', () => {
    const body = [
      '--boundary',
      'Content-Disposition: form-data; name="username"',
      '',
      'ann',
      '--boundary',
      'Content-Disposition: form-data; name="password"',
      '',
      'hunter2',
      '--boundary--',
      '',
    ].join('\r\n');
    const redacted = redactBody(body)!;
    expect(redacted).not.toContain('hunter2');
    expect(redacted).toContain('ann');
    expect(redacted).toContain('--boundary--');
  });

  it('redacts JSON that does not parse as one document', () => {
    expect(redactBody('{"id":1,"token":"abc123"}\n{"id":2,"token":"def\\"456"}')).toBe(
      '{"id":1,"token":"[REDACTED]"}\n{"id":2,"token":"[REDACTED]"}'
    );
    expect(redactBody(')]}\',\n{"password":"hunter2","cvv":123}')).not.toMatch(/hunter2|123/);
  });

  it('leaves ordinary text alone', () => {
    const html = '<form>\n<input name="password" type="password">\n\n<p>a=b&c=d</p>\n-->\n</form>';
    expect(redactBody(html)).toBe(html);
    const css = '.a{color:red}\n.b{margin:0}';
    expect(redactBody(css)).toBe(css);
  });

  it('only truncates when redaction is turned off', () => {
    expect(redactBody('password=hunter2', 1000, false)).toBe('password=hunter2');
  });

  it('handles multi-megabyte bodies quickly', () => {
    const size = 3 * 1024 * 1024;
    const started = performance.now();
    redactBody(`{"a":"${'x'.repeat(size)}`);
    redactBody('<input name="x">\n\n'.repeat(size / 18));
    redactBody('"key" '.repeat(size / 6));
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('redactHeaders', () => {
  it('redacts API key headers in every spelling', () => {
    const headers = redactHeaders({
      apikey: 'K1',
      'x-goog-api-key': 'K2',
      'X-Api-Key': 'K3',
      Authorization: 'Basic abc',
      Accept: 'text/html',
    });
    expect(headers).toEqual({
      apikey: '[REDACTED]',
      'x-goog-api-key': '[REDACTED]',
      'X-Api-Key': '[REDACTED]',
      Authorization: '[REDACTED]',
      Accept: 'text/html',
    });
  });

  it('redacts tokens in URLs carried by headers', () => {
    expect(
      redactHeaders({ Referer: 'https://a.com/p?token=abc&page=2', Location: '/cb?access_token=abc#x=1' })
    ).toEqual({
      Referer: 'https://a.com/p?token=[REDACTED]&page=2',
      Location: '/cb?access_token=[REDACTED]#x=1',
    });
  });
});

describe('redactUrl', () => {
  it('redacts tokens in the fragment', () => {
    expect(redactUrl('https://a.com/cb#access_token=abc&state=1')).toBe(
      'https://a.com/cb#access_token=[REDACTED]&state=1'
    );
    expect(redactUrl('https://a.com/#/cb?access_token=abc')).not.toContain('abc');
  });

  it('still redacts the query string and leaves clean URLs unchanged', () => {
    expect(redactUrl('https://a.com/?token=abc&page=2')).not.toContain('abc');
    expect(redactUrl('https://a.com/docs?page=2#section-3')).toBe('https://a.com/docs?page=2#section-3');
    expect(redactUrl('https://a.com/#access_token=abc', false)).toBe('https://a.com/#access_token=abc');
  });
});
