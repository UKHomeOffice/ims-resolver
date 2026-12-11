'use strict';

const soap = require('strong-soap').soap;
const config = require('../config');
const fv = require('../lib/file-vault-utils');
const logger = require('../lib/logger');

const settings = config.verint;
const flSettings = config.verintFl;

const createClient = async serviceSettings => {
  const credentials = `${settings.apiUser}:${settings.apiPassword}`;
  const authorization = `Basic ${Buffer.from(credentials).toString('base64')}`;

  return new Promise((resolve, reject) =>
    soap.createClient(serviceSettings.wsdl, {
      wsdl_headers: { Authorization: authorization }
    }, (err, client) => {
      if (err) { return reject(err); }
      client.setEndpoint(serviceSettings.endpoint);
      client.setSecurity(new soap.BasicAuthSecurity(settings.apiUser, settings.apiPassword));
      return resolve(client);
    })
  );
};

// Creates a populated form
const createForm = async (client, request) =>
  new Promise((resolve, reject) =>
    client.Create(request, (err, result) => {
      if (err) { return reject(err); }
      return resolve(result);
    })
  );

// Gets details of a form
const getForm = async (client, request) =>
  new Promise((resolve, reject) =>
    client.Get(request, (err, result) => {
      if (err) { return reject(err); }
      return resolve(result);
    })
  );

const addDocumentToRepository = async (client, request) =>
  new Promise((resolve, reject) =>
    client.addDocumentToRepository(request, (err, result) => {
      if (err) { return reject(err); }
      return resolve(result);
    })
  );

const createNotes = async (client, request) =>
  new Promise((resolve, reject) =>
    client.createNotes(request, (err, result) => {
      if (err) { return reject(err); }
      return resolve(result);
    })
  );

const createNote = (attachmentRefs, caseId) => {
  const note = {
    FWTNoteToParentRef: {
      ParentId: caseId,
      ParentType: 0,
      NoteDetails: {
        Text: 'Document attachments',
        NoteLabels: { NoteLabel: '' },
        NoteAttachments: { NoteAttachmentList: [] }
      }
    }
  };

  for (const { name, identifier } of attachmentRefs) {
    note.FWTNoteToParentRef.NoteDetails.NoteAttachments.NoteAttachmentList.push({
      AttachmentName: name,
      AttachmentIdentifier: identifier,
      AttachmentType: 0
    });
  }

  return note;
};

const validateServiceSettings = (serviceSettings, serviceName) => {
  const requiredSettings = [
    serviceSettings?.wsdl,
    serviceSettings?.endpoint,
    settings.apiUser,
    settings.apiPassword
  ];
  if (requiredSettings.some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error(`${serviceName} service configuration is incomplete`);
  }
};

const buildFormData = msg => {
  const fields = (msg.EformFields || []).map(({ FieldName, FieldValue }) => ({
    name: FieldName,
    value: FieldValue
  }));

  if (msg.AdditionalPeople?.length) {
    fields.push({
      name: 'otom_who_add_persons',
      children: {
        child: msg.AdditionalPeople.map(person => ({
          field: person.map(({ Key, StringValue }) => ({
            name: Key,
            value: StringValue
          }))
        }))
      }
    });
  }

  const today = new Date();
  const minutes = today.getMinutes();
  fields.push(
    { name: 'dtBORec', value: today.toLocaleDateString('en-GB') },
    { name: 'tmBORec', value: `${today.getHours()}:${minutes < 10 ? '0' : ''}${minutes}` }
  );

  return {
    'form-data': { field: fields }
  };
};

module.exports = {
  createPublicAllegationsCase: async msg => {
    if (typeof settings.formName !== 'string' || !settings.formName.trim()) {
      throw new Error('Form name is not configured');
    }

    const attachments = msg.Attachments ?? [];
    validateServiceSettings(settings, 'Verint Online Forms');
    if (attachments.length) {
      validateServiceSettings(flSettings, 'Verint FL');
    }

    for (const attachment of attachments) {
      if (
        !attachment ||
        typeof attachment.url !== 'string' || !attachment.url.trim() ||
        typeof attachment.name !== 'string' || !attachment.name.trim()
      ) {
        throw new Error('Attachment URL and filename are required');
      }
    }

    const files = [];
    if (attachments.length) {
      const fvToken = await fv.auth();
      for (const attachment of attachments) {
        const file = await fv.getFile(attachment.url, fvToken);
        files.push({
          name: attachment.name,
          document: {
            FWTDocument: {
              Document: Buffer.from(file).toString('base64'),
              DocumentType: 1,
              DocumentName: attachment.name
            }
          }
        });
      }
    }

    const client = await createClient(settings);
    logger.debug('Verint Online Forms SOAP client created');

    const createRequest = {
      name: settings.formName,
      data: buildFormData(msg)
    };

    const response = await createForm(client, createRequest);
    if (response?.status !== 'success' || !response?.ref) {
      throw new Error('Failed to create Verint form');
    }

    const formRef = response.ref;
    if (files.length) {
      const getResponse = await getForm(client, { ref: formRef });
      if (typeof getResponse?.caseid !== 'string' || !getResponse.caseid) {
        throw new Error('Failed to retrieve case ID for Verint form');
      }

      const flClient = await createClient(flSettings);
      logger.debug('Verint FL SOAP client created');
      const attachmentRefs = [];
      for (const { name, document } of files) {
        const identifier = await addDocumentToRepository(flClient, document);
        if (typeof identifier !== 'string' || !identifier.trim()) {
          throw new Error('Failed to retrieve Verint document reference');
        }
        attachmentRefs.push({ name, identifier });
      }

      await createNotes(flClient, createNote(attachmentRefs, getResponse.caseid));
    }
  }
};
