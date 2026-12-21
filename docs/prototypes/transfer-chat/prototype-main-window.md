# Main window (two columns)

## Question

What the main window looks like in the two-column direction: the device list on the left and the conversation on the right, with a header, a message stream and the input row. It is a single variant with no backend; interaction is visual feedback only (choosing a device, accepting or declining a file).

The part being judged for app updates is the update button at the top of the sidebar, and the confirmation it may ask for:

- The button is there only while an update is downloading (a progress ring), downloaded (a download icon) or installing (a turning circle). Hovering it says which. Only the downloaded one can be clicked; it installs the update and restarts the app.
- It is the leftmost of the icons there, so the theme and settings buttons do not move when it comes and goes.
- While a file has not finished (preparing, awaiting acceptance, being transferred or waiting for its connection), clicking it asks first. Cancel leaves the update downloaded, to be installed later.

## Structure basis

- Two columns, in the look the app has today, is the direction the user chose. The sidebar, the conversation and the input row are drawn from the app's main window.
- The user chose the button's place, at the top of the sidebar with the settings icon, and that installing asks first while a file has not finished. The button's three forms follow Agentshed's update button.
- The confirmation takes the settings dialog's frame and buttons at a smaller width.

## Demo scaffolding

Not part of the design; do not implement.

- A floating "Demo ·" bar (the shared demo bar, which can be dragged or collapsed) has two groups: App update (None, Downloading, Ready, Installing) and Files (Being transferred, None in progress). In the app the first follows the download and the install, and the second follows what is being sent or received; there are no such controls.
- The space around the app window is page chrome.
