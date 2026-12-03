import React from 'react'
import { navigate } from '@reach/router'
import _capitalize from 'lodash/capitalize'
import pluralize from 'pluralize'

import { supportEmailLink } from '~/lib/error-utils'
import { isUserRegisteredForTerra } from '~/providers/UserProvider'

/** Help users get reach us for support */
function SupportMessage({ studyAccession }) {
  return (
    <div>
    Need help? Email us at {supportEmailLink} with the errors,
    your study accession ({studyAccession}),
    and a description or attachment of your file.
    </div>
  )
}

const refresh =
  <a href="" data-analytics-name="sync-validation-refresh">
    Refresh the page
  </a>

/** Whether an issue is about an ontology ID or label, e.g. an unrecognized ID prefix */
export function isOntologyIssue(issue) {
  return issue[1] === 'ontology:label-lookup-error'
}

/** Point users to metadata convention guidance, upon ontology errors */
function OntologyGuidanceNote() {
  const isOnMetadataTab = window.location.search.includes('tab=metadata')

  /** Go to Metadata tab without reloading page, to preserve upload state */
  function goToMetadataTab(event) {
    event.preventDefault()
    navigate('?tab=metadata')
  }

  return (
    <div data-testid="ontology-guidance-note">
      {isOnMetadataTab && <>Review the metadata guidance on this tab for expected ontology IDs.</>}
      {!isOnMetadataTab &&
        <>
          Review the guidance on the <a href="?tab=metadata" onClick={goToMetadataTab}
            data-analytics-name="ontology-guidance-metadata-tab">"Metadata" tab</a> for
          expected ontology IDs.
        </>
      }
    </div>
  )
}

/** Summarize errors and warnings */
function Summary({ messages, category, fileName=null, showRefreshLink=false }) {
  // E.g. "Errors", "Warning"
  const issueTxt = pluralize(_capitalize(category), messages.length)

  if (category === 'error') {
    const redo = showRefreshLink ? refresh : 'Re-choose the file'
    return <p>{issueTxt} found.  {redo} after correcting {fileName}.</p>
  } else {
    return <p>{issueTxt}:</p>
  }
}

/**
 * Show result of file validation issue for upload UI or sync UI
 */
export default function ValidationMessage({
  studyAccession, issues, fileName, isSync=false
}) {
  const errorMsgs = issues.errors?.map(error => error[2])
  const warningMsgs = issues.warnings?.map(warning => warning[2])

  const hasOntologyIssue = !isSync && issues.errors?.some(isOntologyIssue)

  const hasLargeFile = issues.infos?.find(info => info[1] === 'size:large')

  // TODO (SCP-4149): Suggest sync for users not registered for Terra, tailor docs
  const suggestSync = (!isSync && isUserRegisteredForTerra() && hasLargeFile)

  return (
    <>
      { errorMsgs?.length > 0 &&
      <div className="validation-error" data-testid="validation-error">
        <Summary messages={errorMsgs} category='error' fileName={fileName} showRefreshLink={isSync} />
        <ul>{errorMsgs.map((msg, i) => {
          return <li className="validation-error" key={i}>{msg}</li>
        })}
        </ul>
        { hasOntologyIssue && <OntologyGuidanceNote /> }
        <SupportMessage studyAccession={studyAccession} />
        <br/>
      </div>
      }
      { warningMsgs?.length > 0 &&
      <div className="validation-warning" data-testid="validation-warning">
        <Summary messages={warningMsgs} category='warning' />
        <ul>{ warningMsgs.map((msg, index) => {
          return <li className="validation-warning" key={index}>{msg}</li>
        })}</ul>
      </div>
      }
      { suggestSync &&
      <div className="validation-info" data-testid="validation-info">
        <>
      Your file is large.  If it is already in a Google bucket, click "Use bucket path" to add it faster.
        </>
      </div>
      }
    </>
  )
}
