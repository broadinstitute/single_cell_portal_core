import React, { useState } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faChevronDown, faChevronUp, faTimes } from '@fortawesome/free-solid-svg-icons'
import Modal from 'react-bootstrap/Modal'
import { Popover, OverlayTrigger } from 'react-bootstrap'
import LoadingSpinner from '~/lib/LoadingSpinner'
import FileUploadControl from './FileUploadControl'
import Button from 'react-bootstrap/Button'

/** renders its children inside an expandable form with a header for file selection */
export default function ExpandableFileForm({
  file, allFiles, updateFile, allowedFileExts, validationMessages, bucketName,
  saveFile, deleteFile, isInitiallyExpanded, isAnnDataExperience, isLastClustering = false,
  conventionRequired = false, children
}) {
  const [expanded, setExpanded] = useState(isInitiallyExpanded || file.status === 'new')

  const isUploadEnabled = getIsUploadEnabled(isAnnDataExperience, file)

  /** handle a click on the header bar (not the expand button itself) */
  function handleDivClick(e) {
    // if the panel is closed, and this didn't come from a link/button, toggle the header expansion
    if (!expanded && !e.target.closest('button') && !e.target.closest('a')) {
      handleExpansionClick()
    }
    // otherwise do nothing
  }

  /** handle a click on the toggle button itself */
  function handleExpansionClick() {
    setExpanded(!expanded)
  }
  let headerClass = 'flexbox-align-center upload-form-header'
  headerClass = expanded ? `${headerClass} expanded` : headerClass

  return <div className="row top-margin">
    <div className="col-md-12">
      <form id={`file-form-${file._id}`}
        className="form-terra"
        onSubmit={e => e.preventDefault()}
        acceptCharset="UTF-8">
        <div className={headerClass} onClick={handleDivClick}>
          <div onClick={handleExpansionClick} className="expander">
            <button type="button" className="btn-icon" aria-label="expander">
              <FontAwesomeIcon icon={expanded ? faChevronUp : faChevronDown} />
            </button>
          </div>
          {isUploadEnabled && <div className="flexbox">
            <FileUploadControl
              file={file}
              allFiles={allFiles}
              updateFile={updateFile}
              allowedFileExts={allowedFileExts}
              validationMessages={validationMessages}
              bucketName={bucketName}
              isAnnDataExperience={isAnnDataExperience}
              conventionRequired={conventionRequired}/>
          </div>}
          <SaveDeleteButtons {...{
            file, updateFile, saveFile, deleteFile, validationMessages, isAnnDataExperience, allFiles, isLastClustering
          }} />
        </div>
        {expanded && children}
        <SavingOverlay file={file} updateFile={updateFile} />
      </form>
    </div>
  </div>
}

/** renders an overlay if the file is saving, and also displays server error messages */
export function SavingOverlay({ file, updateFile }) {
  const [showCancelModal, setShowCancelModal] = useState(false)
  const showOverlay = file.isSaving || file.isDeleting
  if (!showOverlay) {
    return <></>
  }
  let cancelButtonContent = <></>
  if (file.cancelUpload) {
    cancelButtonContent = <>
      <button className="btn btn-md terra-secondary-btn upload-cancel-btn"
        data-testid="upload-cancel-btn"
        onClick={() => setShowCancelModal(true)}>
        Cancel
      </button>
      <Modal
        show={showCancelModal}
        onHide={() => setShowCancelModal(false)}
        animation={false}>
        <Modal.Body className="">
          Cancel upload and delete file from the portal?
        </Modal.Body>
        <Modal.Footer>
          <button className="btn btn-md btn-primary" data-testid="upload-cancel-yes-btn" onClick={() => {
            file.cancelUpload()
            setShowCancelModal(false)
          }}>Yes</button>
          <button className="btn btn-md terra-secondary-btn" onClick={() => {
            setShowCancelModal(false)
          }}>No</button>
        </Modal.Footer>
      </Modal>
    </>
  }
  return <div className="file-upload-overlay" data-testid="file-upload-overlay">
    {cancelButtonContent}
  </div>
}

/** renders save and delete buttons for a given file */
export function SaveDeleteButtons({
  file, saveFile, deleteFile, validationMessages = {}, isAnnDataExperience, allFiles = [], isLastClustering = false
}) {
  const [showConfirmDeleteModal, setShowConfirmDeleteModal] = useState(false)

  if (file.serverFile?.parse_status === 'failed') {
    return <div className="text-center">
      <div className="validation-error"><FontAwesomeIcon icon={faTimes} /> Parse failed</div>
      <div className="detail">Check your email for details - this file will be removed from the server.</div>
      <button className="terra-secondary-btn" onClick={() => deleteFile(file)}>OK</button>
    </div>
  }

  let deleteButtonToShow
  // if its not AnnDataExperience or if it is as long as it's not Expression nor the last clustering
  // render the normal delete button
  if (!isAnnDataExperience || (file.data_type !== 'expression' && !isLastClustering)) {
    deleteButtonToShow = <DeleteButton
      file={file} deleteFile={deleteFile} setShowConfirmDeleteModal={setShowConfirmDeleteModal}
      isAnnDataExperience={isAnnDataExperience} allFiles={allFiles}
    />
  // if it is AnnDataExperience and is a fresh unparsed clustering allow "x"-ing out
  } else if (isAnnDataExperience && file.status === 'new') {
    deleteButtonToShow = <Button variant='default' className="terra-secondary-btn"
      type='button'
      onClick={() => deleteFile(file)} aria-label='remove-additional-clustering' >
      <FontAwesomeIcon icon={faTimes} />
    </Button>
  }

  let deleteText
  if (file?.remote_location) {
    deleteText = 'will remain in the bucket because you provided a remote path to an existing file.'
  } else {
    deleteText = 'will be removed from the bucket.'
  }

  return <div className="flexbox-align-center button-panel">
    <SaveButton
      file={file} saveFile={saveFile} allFiles={allFiles}
      validationMessages={validationMessages} isAnnDataExperience={isAnnDataExperience}
    />
    {deleteButtonToShow}
    <Modal
      show={showConfirmDeleteModal}
      onHide={() => setShowConfirmDeleteModal(false)}
      animation={false}>
      <Modal.Body className="">
        Are you sure you want to delete {file.name}?<br /><br />
        <span>All corresponding database records will be deleted. The file will <strong>{deleteText}</strong></span>
      </Modal.Body>
      <Modal.Footer>
        <button className="btn btn-md btn-primary" onClick={() => {
          deleteFile(file)
          setShowConfirmDeleteModal(false)
        }}>Delete</button>
        <button className="btn btn-md terra-secondary-btn" onClick={() => {
          setShowConfirmDeleteModal(false)
        }}>Cancel</button>
      </Modal.Footer>
    </Modal>
  </div>
}


/** renders a save button for a given file */
function SaveButton({ file, saveFile, allFiles, validationMessages = {}, isAnnDataExperience }) {
  let saveDisabled
  const validationMessageKeys = Object.keys(validationMessages)
  if (isAnnDataExperience) {
    let annDataValidationMessageKeys
    // ignore file selection error, unless this is the AnnData upload form
    if (file.file_type === 'AnnData') {
      annDataValidationMessageKeys = validationMessageKeys
    } else {
      annDataValidationMessageKeys = validationMessageKeys.filter(key => {
        return key !== 'uploadSelection'
      })
    }
    saveDisabled = annDataValidationMessageKeys.length > 0
  } else {
    saveDisabled = validationMessageKeys.length > 0
  }

  // show parsing in the save button for cluster and expression fragments if AnnData file is parsing
  let showParsingForFragment = false
  let showSavingForFragment = false
  if (isAnnDataExperience) {
    const annDataFile = allFiles.find(f => f.file_type === 'AnnData')

    showParsingForFragment = annDataFile?.serverFile?.parse_status === 'parsing' &&
    ['cluster', 'expression'].includes(file?.data_type)

    showSavingForFragment = annDataFile?.serverFile?.parse_status === 'saving' &&
    ['cluster', 'expression'].includes(file?.data_type)
  }

  const useMainSaveButton = isAnnDataExperience && file?.file_type !== 'AnnData'

  //  primary save button shown by default as the save button
  let saveButton = <button
    style={{ pointerEvents: saveDisabled ? 'none' : 'auto' }}
    type="button"
    className={file.isDirty ? 'btn btn-primary margin-right' : 'btn terra-secondary-btn margin-right'}
    onClick={() => saveFile(file)}
    disabled={saveDisabled || useMainSaveButton}
    aria-disabled={saveDisabled || useMainSaveButton}
    data-testid="file-save">
    Save {file.uploadSelection && <span>&amp; Upload</span>}
  </button>

  // a parsing status to show over the save button for fragments when the AnnData file is parsing
  if (showParsingForFragment) {
    const name = allFiles.find(f => f.file_type === 'AnnData').name
    saveButton = <OverlayTrigger trigger={['hover', 'focus']} rootClose placement="top" overlay={parsingPopup}>
      <span className="detail">Parsing: {name} <LoadingSpinner /></span>
    </OverlayTrigger>
  }

  // a saving status to show over the save button for fragments when the AnnData file is saving
  if (showSavingForFragment) {
    const name = allFiles.find(f => f.file_type === 'AnnData').name
    saveButton = <span className="detail"> Saving: {name} <LoadingSpinner /></span>
  }

  // if saving is disabled, wrap the disabled button in a popover that will show the errors
  if (saveDisabled && validationMessageKeys.length > 0) {
    const validationPopup = <Popover id={`save-invalid-${file._id}`} className="tooltip-wide"><Popover.Body>
      {Object.keys(validationMessages).map(key => <div key={key}>{validationMessages[key]}</div>)}
    </Popover.Body></Popover>
    saveButton = <OverlayTrigger trigger={['hover', 'focus']} rootClose placement="left" overlay={validationPopup}>
      <div>{saveButton}</div>
    </OverlayTrigger>
  } else if (useMainSaveButton) { // for AnnData UX, force user to click save in AnnData tab to prevent saving fragments as undefined files
    const mainSavePopup = <Popover id={`save-invalid-${file._id}`} className="tooltip-wide"><Popover.Body>
      {<div key='use-main-save'>Please use save button in AnnData tab</div>}
    </Popover.Body></Popover>
    saveButton = <OverlayTrigger trigger={['hover', 'focus']} rootClose placement="left" overlay={mainSavePopup}>
      <div>{saveButton}</div>
    </OverlayTrigger>
  } else if (file.isSaving) { // if file is currently saving will show the text "saving" in the button
    const savingText = file.saveProgress ? <span>Uploading {file.saveProgress}% </span> : 'Saving'
    saveButton = <button type="button"
      className="btn btn-primary margin-right">
      {savingText} <LoadingSpinner testId="file-save-spinner" />
    </button>
  }
  return saveButton
}

/**
 * renders a delete button for a given file
 * will show a parsing indicator if the file is parsing (and therefore not deletable) */
function DeleteButton({ file, deleteFile, setShowConfirmDeleteModal, isAnnDataExperience, allFiles }) {
  /** delete file with/without confirmation dialog as appropriate */
  function handleDeletePress() {
    if (file.status === 'new') {
      // it hasn't been uploaded yet, just delete it
      deleteFile(file)
    } else {
      setShowConfirmDeleteModal(true)
    }
  }

  let deleteButtonContent = 'Delete'
  if (file.isDeleting) {
    deleteButtonContent = <span>Deleting <LoadingSpinner testId="file-save-spinner" /></span>
  }
  let deleteButton = <button type="button" className="btn terra-secondary-btn" onClick={handleDeletePress} data-testid="file-delete">
    {deleteButtonContent}
  </button>
  if (file.serverFile?.parse_status === 'parsing') {
    deleteButton = <OverlayTrigger trigger={['hover', 'focus']} rootClose placement="top" overlay={parsingPopup}>
      <span className="detail">Parsing <LoadingSpinner /></span>
    </OverlayTrigger>
  }

  // do not show delete button in fragments if AnnData file is updating, saving, or parsing
  if (isAnnDataExperience) {
    const annDataFile = allFiles.find(f => f.file_type === 'AnnData')
    if (
      ['parsing', 'saving'].includes(annDataFile?.serverFile?.parse_status) &&
      ['cluster', 'expression'].includes(file?.data_type)
    ) {
      return null
    }
  }

  return deleteButton
}

/**
 * Determine whether to show the file upload control buttons.
 * If the file form is for Clustering or Expression Matrix
 * while in AnnData experience mode do not display the buttons
 *
 * @param {boolean} isAnnDataExperience
 * @param {array} allFiles
 * @returns {boolean} Whether to show upload control buttons or not
 */
function getIsUploadEnabled(isAnnDataExperience, file) {
  const isClustering = file.file_type === 'Cluster'
  const isExpressionMatrix = file.file_type === 'Expression Matrix'
  return !((isClustering || isExpressionMatrix) && isAnnDataExperience)
}

const parsingPopup = <Popover id="parsing-tooltip" className="tooltip-wide"><Popover.Body>
  <div>This file is currently being parsed on the server.  <br />
    You will receive an email when the parse is complete (typically within 5-30 minutes, depending on file size). <br />
    You can continue to upload other files during this time. <br />
    You cannot delete files while they are being parsed.
  </div>
</Popover.Body></Popover>
