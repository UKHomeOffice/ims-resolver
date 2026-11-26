jest.mock('axios');

describe('auth', () => {
  it('should throw if tokenUrl is not defined', async () => {
    jest.resetModules();
    jest.mock('../../config', () => ({ keycloak: { tokenUrl: undefined } }));
    const { auth } = require('../../lib/file-vault-utils');

    await expect(auth()).rejects.toThrow('tokenUrlUndefined');
  });
});

describe('getFile', () => {
  it('returns file bytes by default', async () => {
    const axios = require('axios');
    const { getFile } = require('../../lib/file-vault-utils');
    const data = Buffer.from('file');
    axios.mockResolvedValueOnce({ data, headers: { 'content-type': 'application/pdf' } });

    await expect(getFile('http://file-vault/file', { bearer: 'token' })).resolves.toBe(data);
  });

  it('returns MIME metadata when requested', async () => {
    const axios = require('axios');
    const { getFile } = require('../../lib/file-vault-utils');
    const data = Buffer.from('file');
    axios.mockResolvedValueOnce({ data, headers: { 'content-type': 'application/pdf' } });

    await expect(getFile('http://file-vault/file', { bearer: 'token' }, { includeMetadata: true }))
      .resolves.toEqual({ data, mimetype: 'application/pdf' });
  });

  it('returns no MIME metadata when the header is absent', async () => {
    const axios = require('axios');
    const { getFile } = require('../../lib/file-vault-utils');
    const data = Buffer.from('file');
    axios.mockResolvedValueOnce({ data });

    await expect(getFile('http://file-vault/file', { bearer: 'token' }, { includeMetadata: true }))
      .resolves.toEqual({ data, mimetype: undefined });
  });
});
