import {
  getPathwayGenes, colorPathwayGenesByExpression,
  getDotPlotGeneBatches, resolveOfficialSymbol, showOfficialSymbols
} from '~/lib/pathway-expression'
import * as UserProvider from '~/providers/UserProvider'

import {
  pathwayContainerHtml, dotPlotMetrics, manyPathwayGenes
} from './pathway-expression.test-data.js'

import { interestingNames } from './../visualization/pathway.test-data'

describe('Expression overlay for pathway diagram', () => {
  beforeAll(() => {
    // Mock Ideogram cache of gene names ranked by global interest
    window.Ideogram = {
      geneCache: {
        interestingNames
      }
    }
  })

  it('gets objects containing e.g. DOM ID for genes in pathway ', () => {
    jest
      .spyOn(UserProvider, 'getFeatureFlagsWithDefaults')
      .mockReturnValue({
        show_pathway_expression: true
      })

    const body = document.querySelector('body')
    body.insertAdjacentHTML('beforeend', pathwayContainerHtml)
    // Helpful debug technique:
    // const containerDom = document.querySelector('#_ideogramPathwayContainer')
    // console.log('containerDom', containerDom)
    const ranks = ['CSN2', 'NR3C1', 'EGFR', 'PRL']
    const pathwayGenes = getPathwayGenes().filter(g => ranks.includes(g.name))
    expect(pathwayGenes).toHaveLength(4)
    expect(pathwayGenes[0]).toEqual({ domId: 'c2df9', name: 'EGFR' })
  })

  it('colors pathway genes by expression', () => {
    jest
      .spyOn(UserProvider, 'getFeatureFlagsWithDefaults')
      .mockReturnValue({
        show_pathway_expression: true
      })

    const body = document.querySelector('body')
    body.insertAdjacentHTML('beforeend', pathwayContainerHtml)
    const ranks = ['CSN2', 'NR3C1', 'EGFR', 'PRL']
    const pathwayGenes = getPathwayGenes().filter(g => ranks.includes(g.name))

    const annotationLabel = 'LC2'

    colorPathwayGenesByExpression(annotationLabel, dotPlotMetrics)

    const egfrDomId = pathwayGenes.find(g => g.name === 'EGFR').domId
    const egfrRectNode = document.querySelector(`#${egfrDomId} rect`)

    const egfrStyle = getComputedStyle(egfrRectNode)
    const egfrColor = egfrStyle.fill

    // Blue-ish purple (#6800a1) -- base color for scaled mean expression
    // Roughly 88% white / 12% purple -- for percent of cells expressing
    // See color-mix() on MDN:
    // https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/color-mix
    expect(egfrColor).toBe('color-mix(in oklab, #6800a1 12.350979804992676%, white)')
  })

  it('splits big lists of dot plot genes in batches of 50 or less', () => {
    jest
      .spyOn(UserProvider, 'getFeatureFlagsWithDefaults')
      .mockReturnValue({
        show_pathway_expression: true
      })

    expect(manyPathwayGenes).toHaveLength(275)
    const dotPlotGeneBatches = getDotPlotGeneBatches(manyPathwayGenes)

    expect(dotPlotGeneBatches).toHaveLength(6)
    expect(dotPlotGeneBatches[0]).toHaveLength(50)

    // N.B.: Not 25, because there are 18 duplicate gene names in manyPathwayGenes.
    // That's because manyPathwayGenes represents _graphical_ nodes in the diagram,
    // whereas entries in dotPlotGeneBatches represent _genes we want metrics for_,
    // and those are unique by gene name.
    expect(dotPlotGeneBatches.slice(-1)[0]).toHaveLength(7)
  })


  it('resolves gene synonyms in diagrams to official symbols', () => {
    const original = window.Ideogram
    window.Ideogram = {
      geneCache: {
        interestingNames: ['Slc6a3', 'Egfr'],
        nameCaseMap: { slc6a3: 'Slc6a3', egfr: 'Egfr' }
      },
      synonymCache: {
        byGene: { Slc6a3: ['Dat1', 'DAT'], Egfr: ['Erbb1'], Foo: ['Shared'], Bar: ['Shared'] }
      }
    }

    expect(resolveOfficialSymbol('Dat1')).toBe('Slc6a3')
    expect(resolveOfficialSymbol('EGFR')).toBe('Egfr')
    expect(resolveOfficialSymbol('Slc6a3')).toBe('Slc6a3')
    expect(resolveOfficialSymbol('Unknown1')).toBe('Unknown1')
    expect(resolveOfficialSymbol('Shared')).toBeNull()

    window.Ideogram = original
  })

  it('shows official symbols in place of synonyms in diagram nodes', () => {
    const original = window.Ideogram
    window.Ideogram = {
      geneCache: { interestingNames: ['Slc6a3'], nameCaseMap: { slc6a3: 'Slc6a3' } },
      synonymCache: { byGene: { Slc6a3: ['Dat1'] } }
    }
    document.body.insertAdjacentHTML('beforeend', `
      <div id="_ideogramPathwayContainer">
        <g id="syn1" class="DataNode GeneProduct"><rect></rect><text>Dat1</text></g>
      </div>`)

    expect(getPathwayGenes()).toContainEqual({ domId: 'syn1', name: 'Slc6a3' })
    expect(document.querySelector('#syn1 text').textContent).toBe('Dat1')

    showOfficialSymbols()
    expect(getPathwayGenes()).toContainEqual({ domId: 'syn1', name: 'Slc6a3' })

    const node = document.querySelector('#syn1')
    expect(node.querySelector('text').textContent).toBe('Slc6a3')
    expect(node.getAttribute('data-original-label')).toBe('Dat1')

    window.Ideogram = original
  })
})
