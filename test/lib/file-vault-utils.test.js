jest.mock('axios');

describe('auth', () => {
  it('should throw if tokenUrl is not defined', async () => {
    jest.resetModules();
    jest.mock('../../config', () => ({ keycloak: { tokenUrl: undefined } }));
    const { auth } = require('../../lib/file-vault-utils');

    await expect(auth()).rejects.toThrow('tokenUrlUndefined');
  });

  it('propagates authentication request failures', async () => {
    jest.resetModules();
    jest.doMock('../../config', () => ({ keycloak: { tokenUrl: 'http://keycloak/token' } }));
    const axios = require('axios');
    axios.mockRejectedValueOnce(new Error('Authentication failed'));
    const { auth } = require('../../lib/file-vault-utils');

    await expect(auth()).rejects.toThrow('Authentication failed');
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
});
