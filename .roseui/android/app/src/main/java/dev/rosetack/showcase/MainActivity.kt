package dev.rosetack.showcase

import android.app.Activity
import android.os.Bundle

/** Live shell: the Activity starts the engine host and wires the view to it. */
class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        title = "RoseTack"
        val host = RoseEngineHost(this)
        val view = RoseTackView(this)
        view.engine = host
        view.onAction = { node ->
            android.widget.Toast.makeText(
                this@MainActivity,
                "RoseTack action node " + node,
                android.widget.Toast.LENGTH_SHORT
            ).show()
        }
        setContentView(view)
        host.start()
    }
}
