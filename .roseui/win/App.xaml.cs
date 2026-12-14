using System.Windows;

namespace RoseApp;

public partial class App : Application
{
    private void OnStartup(object sender, StartupEventArgs e)
    {
        FrameCatalog.VerifyAll();
        MainWindow = new MainWindow();
        MainWindow.Show();
    }
}
