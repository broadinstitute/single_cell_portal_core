import React, { useState } from 'react'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import '@testing-library/jest-dom'
import Plotly from 'plotly.js-dist'
import jquery from 'jquery'
import { mockPerformance } from '../mock-performance'

import Pathway, { getGeneUrl } from 'components/visualization/Pathway'
import * as PathwayExpression from 'lib/pathway-expression'
import {
  pathwaySvg, interestingNames, pathwayGenes, countsByLabel, morpheusJson,
  dotPlotMetrics
} from './pathway.test-data'
import * as ScpApi from 'lib/scp-api'
import * as MetricsApi from 'lib/metrics-api'

const getPathwayGenes = PathwayExpression.getPathwayGenes
const renderPathwayExpression = PathwayExpression.renderPathwayExpression
const colorPathwayGenesByExpression = PathwayExpression.colorPathwayGenesByExpression

describe('Pathway expression overlay library', () => {
  beforeAll(() => {
    // Mock pathway diagram for
    // "Mammary gland development: pregnancy and lactation - stage 3 of 4" (WP2817)
    document.body.innerHTML =
      `<div id="_ideogramPathwayContainer">` +
        `<div class="_ideoPathwayHeader">` +
          `<a href="https://wikipathways.org/pathways/WP2817" target="_blank">` +
            `Mammary gland development: pregnancy and lactation - stage 3 of 4` +
            `</a>` +
        `</div>` +
      `</div>`;
    const container = document.getElementById('_ideogramPathwayContainer');
    container.insertAdjacentHTML('beforeend', pathwaySvg)

    // Mock Ideogram cache of gene names ranked by global interest
    window.Ideogram = {
      geneCache: {
        interestingNames
      },
      getPathwayOntologies() { return '' },
      drawPathway() {
        document.dispatchEvent(new Event('ideogramDrawPathway'))
      }
    }

    window.SCP = {}
    window.SCP.countsByLabel = countsByLabel

    window.SCP.renderBackgroundDotPlotRegister = {}
    mockPerformance('')

    global.$ = jquery
  })

  it('renders React component', () => {

    const studyAccession = 'SCP152'
    const cluster = 'All Cells UMAP'
    const annotation = { 'name': 'General_Celltype', 'type': 'group', 'scope': 'study', 'values': [ 'B cells', 'CSN1S1 macrophages', 'dendritic cells', 'eosinophils', 'fibroblasts', 'GPMNB macrophages', 'LC1', 'LC2', 'neutrophils', 'removed', 'T cells' ], 'identifier': 'General_Celltype--group--study', 'color_map': { 'B cells': '#e41a1c', 'CSN1S1 macrophages': '#377eb8', 'dendritic cells': '#4daf4a', 'eosinophils': '#984ea3', 'fibroblasts': '#ff7f00', 'GPMNB macrophages': '#a65628', 'LC1': '#f781bf', 'LC2': '#999999', 'neutrophils': '#66c2a5', 'removed': '#fc8d62', 'T cells': '#8da0cb' }}
    const label = 'B cells'
    const pathway = 'WP2817'
    const dimensions = { width: 800, height: 600 }
    const labels = ['B cells', 'CSN1S1 macrophages', 'dendritic cells', 'eosinophils', 'fibroblasts', 'GPMNB macrophages', 'LC1', 'LC2', 'neutrophils', 'T cells']
    const queryFn = function() {}

    render(
      <Pathway
        studyAccession={studyAccession}
        cluster={cluster}
        annotation={annotation}
        label={label}
        pathway={pathway}
        dimensions={dimensions}
        labels={labels}
        queryFn={queryFn}
      />
    )

    const buttons = document.querySelectorAll('.terra-secondary-btn')
    expect(buttons[0].innerHTML).toContain('Genes')

  })

  it('gets genes from pathway diagram', () => {
    const pathwayGenes = getPathwayGenes()

    expect(pathwayGenes).toHaveLength(70)
    expect(pathwayGenes[0]).toEqual({ domId: 'b7503', name: 'EGFR' })
  })

  it('makes API call to render pathway expression', async () => {
    const getPathwayGenesSpy = jest.spyOn(PathwayExpression, 'getPathwayGenes')
    getPathwayGenesSpy.mockImplementation(() => pathwayGenes)

    const fetchMorpheusJson = jest.spyOn(ScpApi, 'fetchMorpheusJson')
    fetchMorpheusJson.mockImplementation(() => Promise.resolve(morpheusJson))

    window.morpheus = {
      BufferedReader: {},
      Util: {},
      HeatMap: function Heatmap() {}
    }

    const studyAccession = 'SCP152'
    const cluster = 'All Cells UMAP'
    const annotation = { 'name': 'General_Celltype', 'type': 'group', 'scope': 'study', 'values': [ 'B cells', 'CSN1S1 macrophages', 'dendritic cells', 'eosinophils', 'fibroblasts', 'GPMNB macrophages', 'LC1', 'LC2', 'neutrophils', 'removed', 'T cells' ], 'identifier': 'General_Celltype--group--study', 'color_map': { 'B cells': '#e41a1c', 'CSN1S1 macrophages': '#377eb8', 'dendritic cells': '#4daf4a', 'eosinophils': '#984ea3', 'fibroblasts': '#ff7f00', 'GPMNB macrophages': '#a65628', 'LC1': '#f781bf', 'LC2': '#999999', 'neutrophils': '#66c2a5', 'removed': '#fc8d62', 'T cells': '#8da0cb' }}
    const label = 'B cells'
    const labels = ['B cells', 'CSN1S1 macrophages', 'dendritic cells', 'eosinophils', 'fibroblasts', 'GPMNB macrophages', 'LC1', 'LC2', 'neutrophils', 'T cells']

    await renderPathwayExpression(studyAccession, cluster, annotation, label, labels)

    expect(fetchMorpheusJson).toHaveBeenCalled()
  })

  it('adds metrics for pathway nodes based on expression', async () => {
    colorPathwayGenesByExpression('B cells', dotPlotMetrics)

    const yy1GeneNode = document.querySelector('#a8005 rect')

    const scaledMeanExpression = parseFloat(yy1GeneNode.getAttribute('data-scaled-mean-expression'))
    const percentExpressing = parseInt(yy1GeneNode.getAttribute('data-percent-expressing'))

    expect(scaledMeanExpression).toBeGreaterThan(1.25)
    expect(scaledMeanExpression).toBeLessThan(1.26)
    expect(percentExpressing).toEqual(75)
  })
})

describe('Gene URL for pathway node click', () => {
  const annotation = { name: 'cell_type', type: 'group', scope: 'study' }

  it('builds URL for gene in same study, cluster, and annotation', () => {
    const location = { href: 'https://localhost:3000/single_cell/study/SCP1/foo?pathway=WP554&tab=pathway#study-visualize' }
    const url = new URL(getGeneUrl('Slc6a3', 'UMAP', annotation, location))
    expect(url.pathname).toBe('/single_cell/study/SCP1/foo')
    expect(url.searchParams.get('genes')).toBe('Slc6a3')
    expect(url.searchParams.get('cluster')).toBe('UMAP')
    expect(url.searchParams.get('annotation')).toBe('cell_type--group--study')
    expect(url.searchParams.has('pathway')).toBe(false)
    expect(url.searchParams.has('tab')).toBe(false)
  })

  it('keeps cluster and annotation already in URL', () => {
    const location = { href: 'https://localhost:3000/single_cell/study/SCP1/foo?pathway=WP554&cluster=tSNE&annotation=x--group--cluster' }
    const url = new URL(getGeneUrl('Egfr', 'UMAP', annotation, location))
    expect(url.searchParams.get('cluster')).toBe('tSNE')
    expect(url.searchParams.get('annotation')).toBe('x--group--cluster')
  })
})

describe('Clicking gene nodes in pathway diagram', () => {
  const annotation = { name: 'cell_type', type: 'group', scope: 'study' }

  /** Render pathway component, with a gene node and a non-gene node in the diagram */
  function renderWithNodes() {
    window.Ideogram = {
      geneCache: { interestingNames },
      pathwayJson: { pathway: { id: 'WP554', name: 'Test pathway' } },
      drawPathway() {}
    }
    window.SCP = {}
    mockPerformance('')

    render(
      <Pathway
        studyAccession="SCP1"
        cluster="UMAP"
        annotation={annotation}
        label="B cells"
        pathway="WP554"
        dimensions={{ width: 800, height: 600 }}
        labels={['B cells']}
        queryFn={() => {}}
      />
    )

    document.querySelector('.pathway-diagram').insertAdjacentHTML('beforeend',
      '<svg>' +
        '<g id="gene1" class="DataNode GeneProduct"><rect></rect><text>Slc6a3</text></g>' +
        '<g id="metab1" class="DataNode Metabolite"><rect></rect><text>Dopamine</text></g>' +
      '</svg>'
    )
  }

  beforeEach(() => {
    jest.spyOn(window, 'open').mockImplementation(() => {})
    jest.spyOn(MetricsApi, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('opens gene in same study, cluster, and annotation in new tab', () => {
    renderWithNodes()

    fireEvent.click(document.querySelector('#gene1 text'))

    expect(window.open).toHaveBeenCalledTimes(1)
    const [urlString, target] = window.open.mock.calls[0]
    const url = new URL(urlString)
    expect(target).toBe('_blank')
    expect(url.searchParams.get('genes')).toBe('Slc6a3')
    expect(url.searchParams.get('cluster')).toBe('UMAP')
    expect(url.searchParams.get('annotation')).toBe('cell_type--group--study')
    expect(url.searchParams.has('pathway')).toBe(false)
  })

  it('does not open new tab when clicking non-gene nodes', () => {
    renderWithNodes()

    fireEvent.click(document.querySelector('#metab1 text'))

    expect(window.open).not.toHaveBeenCalled()
  })
})
