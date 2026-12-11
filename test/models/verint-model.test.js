jest.mock('strong-soap', () => ({
  soap: {
    createClient: jest.fn(),
    BasicAuthSecurity: jest.fn()
  }
}));

jest.mock('../../config', () => ({
  verint: {
    wsdl: 'http://test-wsdl',
    endpoint: 'http://test-endpoint',
    apiUser: 'testUser',
    apiPassword: 'testPass',
    formName: 'allegations'
  },
  verintFl: {
    wsdl: 'http://test-fl-wsdl',
    endpoint: 'http://test-fl-endpoint'
  }
}));

jest.mock('../../lib/file-vault-utils', () => ({
  auth: jest.fn(),
  getFile: jest.fn()
}));

const { soap } = require('strong-soap');
const config = require('../../config');
const fv = require('../../lib/file-vault-utils');
const { createPublicAllegationsCase } = require('../../models/verint-model');

const onlineFormsClient = {
  setEndpoint: jest.fn(),
  setSecurity: jest.fn(),
  Create: jest.fn(),
  Get: jest.fn()
};

const flClient = {
  setEndpoint: jest.fn(),
  setSecurity: jest.fn(),
  addDocumentToRepository: jest.fn(),
  createNotes: jest.fn()
};

beforeEach(() => {
  jest.clearAllMocks();
  soap.createClient.mockImplementation((wsdl, options, callback) => callback(null,
    wsdl === 'http://test-fl-wsdl' ? flClient : onlineFormsClient
  ));
  onlineFormsClient.Create.mockImplementation((request, callback) => callback(null, {
    status: 'success',
    ref: 'FORM-001'
  }));
  onlineFormsClient.Get.mockImplementation((request, callback) => callback(null, { caseid: 'CASE-001' }));
  flClient.addDocumentToRepository.mockImplementation((request, callback) => callback(null, 'DOC-001'));
  flClient.createNotes.mockImplementation((request, callback) => callback(null, 'NOTE-001'));
  fv.auth.mockResolvedValue({ bearer: 'test-token' });
  fv.getFile.mockImplementation(async url => Buffer.from(`content for ${url}`));
});

describe('Verint submission model', () => {
  it('rejects incomplete Online Forms settings before creating a client', async () => {
    const originalEndpoint = config.verint.endpoint;
    config.verint.endpoint = '';

    await expect(createPublicAllegationsCase({ EformFields: [], Attachments: [] }))
      .rejects.toThrow('Verint Online Forms service configuration is incomplete');

    expect(soap.createClient).not.toHaveBeenCalled();
    config.verint.endpoint = originalEndpoint;
  });

  it('rejects incomplete FL settings before creating a form when attachments are present', async () => {
    const originalEndpoint = config.verintFl.endpoint;
    config.verintFl.endpoint = '';

    await expect(createPublicAllegationsCase({
      EformFields: [],
      Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
    })).rejects.toThrow('Verint FL service configuration is incomplete');

    expect(onlineFormsClient.Create).not.toHaveBeenCalled();
    config.verintFl.endpoint = originalEndpoint;
  });

  it('should create a populated form', async () => {
    await createPublicAllegationsCase({
      EformFields: [{ FieldName: 'rdcrimetype', FieldValue: 'Immigration Crime' }],
      Attachments: []
    });

    const createRequest = onlineFormsClient.Create.mock.calls[0][0];
    expect(createRequest).toMatchObject({ name: 'allegations' });
    expect(createRequest.caseid).toBeUndefined();
    expect(onlineFormsClient.Create).toHaveBeenCalledTimes(1);
    expect(onlineFormsClient.Get).not.toHaveBeenCalled();
    expect(flClient.addDocumentToRepository).not.toHaveBeenCalled();
    expect(fv.auth).not.toHaveBeenCalled();

    const fields = createRequest.data['form-data'].field;
    expect(fields).toEqual(expect.arrayContaining([
      { name: 'rdcrimetype', value: 'Immigration Crime' },
      { name: 'dtBORec', value: expect.any(String) },
      { name: 'tmBORec', value: expect.any(String) }
    ]));
  });

  it('maps additional people into the one-to-many form field', async () => {
    await createPublicAllegationsCase({
      EformFields: [{ FieldName: 'CrimeType', FieldValue: 'Immigration' }],
      AdditionalPeople: [
        [
          { Key: 'txperson_first_name', StringValue: 'Name1' },
          { Key: 'txperson_last_name', StringValue: 'Sname1' }
        ],
        [
          { Key: 'txperson_first_name', StringValue: 'Name2' },
          { Key: 'txperson_last_name', StringValue: 'Sname2' }
        ]
      ],
      Attachments: []
    });

    const fields = onlineFormsClient.Create.mock.calls[0][0].data['form-data'].field;
    expect(fields).toContainEqual({
      name: 'otom_who_add_persons',
      children: {
        child: [
          {
            field: [
              { name: 'txperson_first_name', value: 'Name1' },
              { name: 'txperson_last_name', value: 'Sname1' }
            ]
          },
          {
            field: [
              { name: 'txperson_first_name', value: 'Name2' },
              { name: 'txperson_last_name', value: 'Sname2' }
            ]
          }
        ]
      }
    });
  });

  it('uploads files through FL and creates a note for the case', async () => {
    await createPublicAllegationsCase({
      EformFields: [],
      Attachments: [
        { name: 'one.pdf', url: 'https://files/one' },
        { name: 'two.txt', url: 'https://files/two' }
      ]
    });

    expect(fv.getFile.mock.calls.map(([url]) => url)).toEqual([
      'https://files/one',
      'https://files/two'
    ]);
    expect(onlineFormsClient.Get).toHaveBeenCalledWith({ ref: 'FORM-001' }, expect.any(Function));
    expect(onlineFormsClient.setEndpoint).toHaveBeenCalledWith('http://test-endpoint');
    expect(flClient.setEndpoint).toHaveBeenCalledWith('http://test-fl-endpoint');
    expect(soap.BasicAuthSecurity).toHaveBeenNthCalledWith(1, 'testUser', 'testPass');
    expect(soap.BasicAuthSecurity).toHaveBeenNthCalledWith(2, 'testUser', 'testPass');
    expect(flClient.addDocumentToRepository.mock.calls.map(([request]) => request)).toEqual([
      {
        FWTDocument: {
          Document: Buffer.from('content for https://files/one').toString('base64'),
          DocumentType: 1,
          DocumentName: 'one.pdf'
        }
      },
      {
        FWTDocument: {
          Document: Buffer.from('content for https://files/two').toString('base64'),
          DocumentType: 1,
          DocumentName: 'two.txt'
        }
      }
    ]);

    expect(flClient.createNotes.mock.calls[0][0].FWTNoteToParentRef).toMatchObject({
      ParentId: 'CASE-001',
      ParentType: 0,
      NoteDetails: {
        NoteAttachments: {
          NoteAttachmentList: [
            { AttachmentName: 'one.pdf', AttachmentIdentifier: 'DOC-001', AttachmentType: 0 },
            { AttachmentName: 'two.txt', AttachmentIdentifier: 'DOC-001', AttachmentType: 0 }
          ]
        }
      }
    });
  });

  it.each([undefined, null, '', '   ', 42])(
    'rejects invalid FL document references: %p',
    async identifier => {
      flClient.addDocumentToRepository.mockImplementationOnce((request, callback) => callback(null, identifier));

      await expect(createPublicAllegationsCase({
        Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
      })).rejects.toThrow('Failed to retrieve Verint document reference');

      expect(flClient.addDocumentToRepository).toHaveBeenCalledTimes(1);
      expect(flClient.createNotes).not.toHaveBeenCalled();
    }
  );

  it('validates every attachment before creating a form', async () => {
    await expect(createPublicAllegationsCase({
      EformFields: [],
      Attachments: [
        { name: 'one.pdf', url: 'https://files/one' },
        { name: 'two.pdf' }
      ]
    })).rejects.toThrow('Attachment URL and filename are required');

    expect(onlineFormsClient.Create).not.toHaveBeenCalled();
    expect(fv.auth).not.toHaveBeenCalled();
  });

  it('rejects File Vault failures before creating a form', async () => {
    fv.getFile.mockRejectedValueOnce(new Error('File Vault error'));

    await expect(createPublicAllegationsCase({
      EformFields: [],
      Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
    })).rejects.toThrow('File Vault error');

    expect(onlineFormsClient.Create).not.toHaveBeenCalled();
  });

  it('rejects File Vault authentication failures before creating a form', async () => {
    fv.auth.mockRejectedValueOnce(new Error('Authentication error'));

    await expect(createPublicAllegationsCase({
      Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
    })).rejects.toThrow('Authentication error');

    expect(fv.getFile).not.toHaveBeenCalled();
    expect(soap.createClient).not.toHaveBeenCalled();
  });

  it('rejects missing file contents before creating a form', async () => {
    fv.getFile.mockResolvedValueOnce(undefined);

    await expect(createPublicAllegationsCase({
      EformFields: [],
      Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
    })).rejects.toThrow();

    expect(onlineFormsClient.Create).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'failure', ref: null }],
    [{ status: 'success' }],
    [undefined]
  ])('rejects unsuccessful Create responses: %s', async response => {
    onlineFormsClient.Create.mockImplementationOnce((request, callback) => callback(null, response));

    await expect(createPublicAllegationsCase({ EformFields: [], Attachments: [] }))
      .rejects.toThrow('Failed to create Verint form');
  });

  it('propagates Online Forms client and Create errors', async () => {
    soap.createClient.mockImplementationOnce((wsdl, options, callback) => callback(new Error('client failed')));
    await expect(createPublicAllegationsCase({})).rejects.toThrow('client failed');

    onlineFormsClient.Create.mockImplementationOnce((request, callback) => callback(new Error('create failed')));
    await expect(createPublicAllegationsCase({})).rejects.toThrow('create failed');
    expect(onlineFormsClient.Get).not.toHaveBeenCalled();
  });

  it('rejects Get failures before uploading documents', async () => {
    onlineFormsClient.Get.mockImplementationOnce((request, callback) => callback(new Error('Get failed')));

    await expect(createPublicAllegationsCase({
      EformFields: [],
      Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
    })).rejects.toThrow('Get failed');

    expect(flClient.addDocumentToRepository).not.toHaveBeenCalled();
  });

  it.each([undefined, {}, { caseid: '' }, { caseid: 42 }])('rejects invalid case ID: %s', async response => {
    onlineFormsClient.Get.mockImplementationOnce((request, callback) => callback(null, response));

    await expect(createPublicAllegationsCase({
      Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
    })).rejects.toThrow('Failed to retrieve case ID for Verint form');

    expect(flClient.addDocumentToRepository).not.toHaveBeenCalled();
  });

  it('propagates FL client creation failures', async () => {
    soap.createClient.mockImplementation((wsdl, options, callback) => {
      callback(wsdl === 'http://test-fl-wsdl' ? new Error('FL unavailable') : null, onlineFormsClient);
    });

    await expect(createPublicAllegationsCase({
      Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
    })).rejects.toThrow('FL unavailable');
    expect(flClient.addDocumentToRepository).not.toHaveBeenCalled();
  });

  it('stops uploading and does not create a note when a document upload fails', async () => {
    flClient.addDocumentToRepository.mockImplementationOnce((request, callback) => {
      callback(new Error('upload failed'));
    });

    await expect(createPublicAllegationsCase({
      Attachments: [
        { name: 'one.pdf', url: 'https://files/one' },
        { name: 'two.pdf', url: 'https://files/two' }
      ]
    })).rejects.toThrow('upload failed');
    expect(flClient.addDocumentToRepository).toHaveBeenCalledTimes(1);
    expect(flClient.createNotes).not.toHaveBeenCalled();
  });

  it('rejects note creation failures', async () => {
    flClient.createNotes.mockImplementationOnce((request, callback) => callback(new Error('Create note failed')));

    await expect(createPublicAllegationsCase({
      EformFields: [],
      Attachments: [{ name: 'one.pdf', url: 'https://files/one' }]
    })).rejects.toThrow('Create note failed');
  });
});
