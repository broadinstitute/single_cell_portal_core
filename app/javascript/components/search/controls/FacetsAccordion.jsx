import React from 'react'
import FacetControl from './FacetControl'

/**
 * Expandable sections for facets in "More facets" popup
 */
export default function FacetsAccordion(props) {
  return (
    <div className='panel-group' id='facets-accordion'>
      {
        props.facets.map((facet, i) => {
          return (
            <FacetControl facet={facet} key={i}/>
          )
        })
      }
    </div>
  )
}
