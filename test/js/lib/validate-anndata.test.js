import {
  getHdf5File, parseAnnDataFile, getAnnDataHeaders, checkOntologyIdFormat, getOntologyIdsAndLabels,
  checkOntologyLabelsAndIds, findMatchingGroup, validateXMatrix
} from 'lib/validation/validate-anndata'
import { fetchOntologies } from '~/lib/validation/ontology-validation'
const fetch = require('node-fetch')
import {
  nodeCaches, nodeHeaders, nodeRequest, nodeResponse
} from './node-web-api'

const BASE_URL = 'https://github.com/broadinstitute/single_cell_portal_core/raw/development/test/test_data/anndata'
const CONVENTION_REQUIRED = true

describe('Client-side file validation for AnnData', () => {
  beforeAll(() => {
    jest.setTimeout(10000)
    global.fetch = fetch

    global.caches = nodeCaches;
    global.Response = nodeResponse
    global.Request = nodeRequest
    global.Headers = nodeHeaders
  })

  it('Parses AnnData headers', async () => {
    const url = `${BASE_URL}/valid.h5ad`
    const expectedHeaders = [
      '_index',
      'biosample_id',
      'disease',
      'disease__ontology_label',
      'donor_id',
      'library_preparation_protocol',
      'library_preparation_protocol__ontology_label',
      'organ',
      'organ__ontology_label',
      'sex',
      'species',
      'species__ontology_label'
    ]
    const remoteProps = { url }
    const hdf5File = await getHdf5File(url, remoteProps, CONVENTION_REQUIRED)
    const headers = await getAnnDataHeaders(hdf5File)
    expect(headers).toEqual(expectedHeaders)
  }, 10000)

  it('Reports AnnData with valid headers as valid', async () => {
    const url = `${BASE_URL}/valid.h5ad`
    const parseResults = await parseAnnDataFile(url, {}, CONVENTION_REQUIRED)
    expect(parseResults.issues).toHaveLength(0)
  }, 10000)

  it('Reports AnnData with invalid headers as invalid', async () => {
    const url = `${BASE_URL}/invalid_header_no_species.h5ad`
    const parseResults = await parseAnnDataFile(url, {}, CONVENTION_REQUIRED)

    expect(parseResults.issues).toHaveLength(1)

    const expectedIssue = [
      'error',
      'format:cap:metadata-missing-column',
      'File is missing required obs keys: species'
    ]
    expect(parseResults.issues[0]).toEqual(expectedIssue)
  }, 10000)

  it('Reports valid ontology IDs as valid', async () => {
    const issues = await checkOntologyIdFormat(
      // Underscore or colon can delimit shortname and number;
      // disease can use MONDO or PATO IDs.
      'disease', ['MONDO_0000001', 'MONDO:0000001', 'PATO:0000001']
    )
    expect(issues).toHaveLength(0)
  })

  /* TODO: Uncomment this after PR merge
  it('Parses AnnData rows with colon ontology ID separator and detects no issues', async () => {
    const url = `${BASE_URL}/valid_with_colon.h5ad`
    const parseResults = await parseAnnDataFile(url)
    expect(parseResults.issues).toHaveLength(0)
  })
  */

  it('Parses AnnData rows and reports invalid ontology IDs', async () => {
    const url = `${BASE_URL}/invalid_disease_id.h5ad`
    const parseResults = await parseAnnDataFile(url, {}, CONVENTION_REQUIRED)

    expect(parseResults.issues).toHaveLength(1)

    const expectedIssue = [
      'error',
      'ontology:label-lookup-error',
      'Ontology ID "FOO_0000042" is not among accepted ontologies (MONDO, PATO) for key "disease"'
    ]
    expect(parseResults.issues[0]).toEqual(expectedIssue)
  }, 10000)

  it('validates ontology ids for given column', async () => {
    const ontologies = await fetchOntologies()
    const url = `${BASE_URL}/valid.h5ad`
    const remoteProps = { url }
    const hdf5File = await getHdf5File(url, remoteProps)
    const key = 'disease'
    const groups = await getOntologyIdsAndLabels(key, hdf5File)
    let issues = await checkOntologyLabelsAndIds(key, ontologies, groups)
    expect(issues).toHaveLength(0)
  }, 10000)

  it('finds invalidate ontology entries for a given column', async () => {
    const ontologies = await fetchOntologies()
    const url = `${BASE_URL}/invalid_disease_label.h5ad`
    const remoteProps = { url }
    const hdf5File = await getHdf5File(url, remoteProps)
    const key = 'disease'
    const groups = await getOntologyIdsAndLabels(key, hdf5File)
    let issues = await checkOntologyLabelsAndIds(key, ontologies, groups)
    expect(issues).toHaveLength(1)
  }, 10000)

  it('reads ontology IDs and labels from non-categorical obs columns', async () => {
    // Plain (non-categorical) string arrays are stored as datasets, not groups
    // with `categories` and `codes`.  Such datasets have no `values` array.
    const dataset = (name, value) => ({ name, value: Promise.resolve(value) })
    const hdf5File = {
      get: async () => ({
        values: [
          dataset('/obs/disease', ['MONDO_0005015', 'MONDO_0005015']),
          dataset('/obs/disease__ontology_label', ['diabetes mellitus', 'diabetes mellitus'])
        ]
      })
    }

    const groups = await getOntologyIdsAndLabels('disease', hdf5File)
    expect(groups).toEqual([
      ['MONDO_0005015', 'MONDO_0005015'], null,
      ['diabetes mellitus', 'diabetes mellitus'], null
    ])

    const ontologies = { mondo: { MONDO_0005015: ['diabetes mellitus'] } }
    const issues = await checkOntologyLabelsAndIds('disease', ontologies, groups)
    expect(issues).toHaveLength(0)
  })

  it('nudges toward expected ontology prefix when ontology ID is malformed', () => {
    const messageFor = id => checkOntologyIdFormat('disease', [id])[0][2]

    // Not an ontology ID at all
    expect(messageFor('No')).toBe(
      'Ontology ID "No" for key "disease" is not an ontology ID.  ' +
      'Expected an ID with one of these prefixes: MONDO, PATO, e.g. "MONDO_0000001"'
    )

    // Number without prefix
    expect(messageFor('0005015')).toBe(
      'Ontology ID "0005015" for key "disease" lacks an ontology prefix.  ' +
      'Did you mean "MONDO_0005015" or "PATO_0005015"?'
    )

    // Wrong letter case in prefix
    expect(messageFor('mondo_0005015')).toBe(
      'Ontology ID "mondo_0005015" for key "disease" has prefix "mondo", ' +
      'which must be "MONDO", e.g. "MONDO_0005015"'
    )

    // Unaccepted prefix
    expect(messageFor('FOO_0000042')).toBe(
      'Ontology ID "FOO_0000042" is not among accepted ontologies (MONDO, PATO) for key "disease"'
    )
  })

  it('reports each invalid ontology ID once, even if repeated across cells', () => {
    const issues = checkOntologyIdFormat('disease', ['No', 'No', 'No', 'MONDO_0005015', 'No'])
    expect(issues).toHaveLength(1)
    expect(issues[0][2]).toContain('Ontology ID "No"')
  })

  it('reports AnnData without "X" matrix, suggesting layers as source', async () => {
    const layers = { keys: Promise.resolve(['counts', 'data']) }
    const hdf5File = {
      keys: Promise.resolve(['layers', 'obs', 'var']),
      get: async () => layers
    }

    const issues = await validateXMatrix(hdf5File)

    expect(issues).toEqual([[
      'error',
      'format:cap:anndata-missing-x-matrix',
      'File is missing an "X" matrix (adata.X), which is required for expression data.  ' +
      'This file has layers ("counts", "data"); set adata.X to the layer with normalized ' +
      'expression, e.g. adata.X = adata.layers["data"]'
    ]])
  })

  it('reports AnnData without "X" matrix or layers', async () => {
    const issues = await validateXMatrix({ keys: Promise.resolve(['obs', 'var']) })
    expect(issues).toHaveLength(1)
    expect(issues[0][2]).toBe(
      'File is missing an "X" matrix (adata.X), which is required for expression data.'
    )
  })

  it('reports no issue for AnnData with "X" matrix', async () => {
    const issues = await validateXMatrix({ keys: Promise.resolve(['X', 'obs', 'var']) })
    expect(issues).toHaveLength(0)
  })

  it('finds the correct obs group based on name', () => {
    const validGroup = { name: '/obs/cell_type' }
    const invalidGroup = { name: '/obs/author_cell_type' }
    expect(findMatchingGroup(validGroup, 'cell_type')).toBeTruthy()
    expect(findMatchingGroup(invalidGroup, 'cell_type')).not.toBeTruthy()
  })

  // TODO (SCP-5813): Uncomment this test upon completing "Enable ontology validation for remote AnnData"
  //
  // it('Parses AnnData rows and reports invalid ontology labels', async () => {
  //   const url = `${BASE_URL}/invalid_disease_label.h5ad`
  //   const parseResults = await parseAnnDataFile(url)

  //   expect(parseResults.issues).toHaveLength(1)

  //   const expectedIssue = [
  //     'error',
  //     'ontology:label-lookup-error',
  //     'Invalid disease label "foo".  Valid labels for MONDO_0018076: tuberculosis, tuberculosis disease, active tuberculosis, Kochs disease, TB',
  //     {
  //       'subtype': 'ontology:invalid-label'
  //     }
  //   ]
  //   expect(parseResults.issues[0]).toEqual(expectedIssue)
  // })
})
