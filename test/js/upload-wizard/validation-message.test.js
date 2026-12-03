import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import '@testing-library/jest-dom'
import * as ReachRouter from '@reach/router'

import ValidationMessage from 'components/validation/ValidationMessage'

const ontologyIssue = [
  'error', 'ontology:label-lookup-error',
  'Ontology ID "No" for key "disease" is not an ontology ID.'
]
const otherIssue = ['error', 'format:cap:metadata-missing-column', 'File is missing required obs keys: species']

describe('Validation message guidance for ontology errors', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    window.history.pushState({}, '', '/')
  })

  it('links to Metadata tab guidance upon ontology errors', () => {
    const navigateSpy = jest.spyOn(ReachRouter, 'navigate').mockImplementation(() => {})

    render(
      <ValidationMessage
        studyAccession="SCP1" issues={{ errors: [ontologyIssue] }} fileName="foo.h5ad"
      />
    )

    expect(screen.getByTestId('ontology-guidance-note')).toBeInTheDocument()
    const link = screen.getByText('"Metadata" tab')
    expect(link).toHaveAttribute('href', '?tab=metadata')

    fireEvent.click(link)
    expect(navigateSpy).toHaveBeenCalledWith('?tab=metadata')
  })

  it('does not link to itself when already on Metadata tab', () => {
    window.history.pushState({}, '', '/upload?tab=metadata')

    render(
      <ValidationMessage
        studyAccession="SCP1" issues={{ errors: [ontologyIssue] }} fileName="foo.h5ad"
      />
    )

    expect(screen.getByTestId('ontology-guidance-note')).toHaveTextContent('guidance on this tab')
    expect(screen.queryByText('"Metadata" tab')).not.toBeInTheDocument()
  })

  it('omits note for non-ontology errors', () => {
    render(
      <ValidationMessage
        studyAccession="SCP1" issues={{ errors: [otherIssue] }} fileName="foo.h5ad"
      />
    )

    expect(screen.queryByTestId('ontology-guidance-note')).not.toBeInTheDocument()
  })
})
