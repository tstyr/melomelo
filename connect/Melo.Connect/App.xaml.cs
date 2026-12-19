using System.Windows;

namespace Melo.Connect;

public partial class App : Application
{
    protected override void OnStartup(StartupEventArgs args)
    {
        base.OnStartup(args);
        MainWindow = new MainWindow(args.Args.Length == 1 ? args.Args[0] : null);
        MainWindow.Show();
    }
}
