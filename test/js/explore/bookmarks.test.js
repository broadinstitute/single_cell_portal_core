/* eslint-disable no-tabs */
/**
 * @fileoverview Tests for bookmarks functionality
 */

import * as Reach from '@reach/router'
import React from 'react'
import { render, fireEvent, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import * as UserProvider from '~/providers/UserProvider'
import BookmarkManager from 'components/bookmarks/BookmarkManager'
import * as ScpApi from 'lib/scp-api'
import _cloneDeep from 'lodash/cloneDeep'

describe('Bookmarks manager', () => {
  const bookmarks = [
    {
      'id' : '65c5571794ec8f2b83bb7640',
      'name': 'tSNE',
      'path': '/single_cell/study/SCP1234?cluster=tSNE&annotation=louvain--group--study&subsample=all',
      'description': 'Default annotation'
    }
  ]
  const clearExploreParams = jest.fn()
  const routerNav = jest.spyOn(Reach, 'navigate')
  routerNav.mockImplementation(() => {})
  const locationMock = jest.spyOn(Reach, 'useLocation')
  locationMock.mockImplementation(() => (
    { pathname: "/single_cell/study/SCP1234", search: '' }
  ))

  it('shows login notice', async () => {
    jest.spyOn(UserProvider, 'isUserLoggedIn').mockReturnValue(false)
    const clearExploreParams = jest.fn()

    const { container } = render(
      <BookmarkManager bookmarks={[]} clearExploreParams={clearExploreParams} />
    )
    const loginNotice = container.querySelector('#bookmark-login-notice')
    expect(loginNotice).toBeInTheDocument()
    expect(loginNotice.getAttribute('href')).toEqual('/single_cell/users/auth/google_oauth2')
  })

  it('shows bookmark form', async () => {
    jest.spyOn(UserProvider, 'isUserLoggedIn').mockReturnValue(true)

    const { container } = render(
      <BookmarkManager bookmarks={bookmarks} clearExploreParams={clearExploreParams} />
    )
    const bookmarkManager = container.querySelector('#bookmark-manager')
    expect(bookmarkManager).toBeInTheDocument()
    fireEvent.click(bookmarkManager)
    expect(await screen.queryByLabelText('Bookmark name')).toBeVisible()
  })

  it('shows all bookmarks', async () => {
    jest.spyOn(UserProvider, 'isUserLoggedIn').mockReturnValue(true)
    jest.spyOn(ScpApi, 'fetchBookmarks').mockImplementation(params => {
      const response = _cloneDeep(bookmarks)
      return Promise.resolve(response)
    })

    const { container } = render(
      <BookmarkManager bookmarks={bookmarks} clearExploreParams={clearExploreParams} />
    )
    const bookmarkManager = container.querySelector('#bookmark-manager')
    fireEvent.click(bookmarkManager)
    const allBookarks = await screen.getByText('All bookmarks')
    fireEvent.click(allBookarks)
    const modal = await screen.findByTestId('bookmarks-list-modal')
    expect(modal).toBeVisible()
    await waitFor(() => {
      expect(modal.querySelectorAll('.bookmarks-list-item').length).toBe(1)
    })
  })
})
