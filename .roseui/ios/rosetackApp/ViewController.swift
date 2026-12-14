import UIKit

final class ViewController: UIViewController {
    private var roseEngine: RoseEngine?

    override func loadView() {
        // Live relayout: start the engine (JavaScriptCore) when the bundle is
        // embedded; nil keeps the scaled embedded breakpoint frame.
        roseEngine = RoseEngine(bundle: roseEngineBundle)
        roseEngine?.start(treesJSON: roseTreesJSON, themeJSON: roseThemeJSON)
        let v = RoseTackView()
        v.engine = roseEngine
        v.frame = CGRect(
            x: 0, y: 0,
            width: RoseTackView.viewportWidth,
            height: RoseTackView.viewportHeight
        )
        v.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        v.onAction = { [weak self] node in
            self?.title = "RoseTack · node " + String(node)
        }
        view = v
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "RoseTack"
        view.backgroundColor = .systemBackground
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
}
