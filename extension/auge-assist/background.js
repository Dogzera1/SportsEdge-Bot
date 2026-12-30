'use strict';
if (chrome.sidePanel) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
} else {
  // Opera has no chrome.sidePanel: the panel opens in a window of its own.
  chrome.action.onClicked.addListener(() => chrome.windows.create({ url: 'panel.html', type: 'popup', width: 420,
    height: 860 }));
}
