//= require bootstrap/dist/js/bootstrap.bundle

/*
 * Bootstrap 5 (with bundled Popper), loaded synchronously after jQuery.
 *
 * Bootstrap 5 only registers its jQuery plugins when DOMContentLoaded fires. Inline view scripts call
 * $(...).modal()/.tooltip() while the page is still parsing, so register the plugins immediately. Bootstrap's own
 * later registration just re-assigns the same functions.
 */
;(function ($, bootstrap) {
  if (!$ || !bootstrap) { return }
  ;['Alert', 'Button', 'Carousel', 'Collapse', 'Dropdown', 'Modal', 'Offcanvas', 'Popover', 'ScrollSpy', 'Tab', 'Toast', 'Tooltip']
    .forEach(function (name) {
      var Plugin = bootstrap[name]
      if (!Plugin) { return }
      var pluginName = Plugin.NAME
      var noConflict = $.fn[pluginName]
      $.fn[pluginName] = Plugin.jQueryInterface
      $.fn[pluginName].Constructor = Plugin
      $.fn[pluginName].noConflict = function () {
        $.fn[pluginName] = noConflict
        return Plugin.jQueryInterface
      }
    })
})(window.jQuery, window.bootstrap)
