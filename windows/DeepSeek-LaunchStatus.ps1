param($Status)
# Loaded as UTF-8 by the launcher, including under Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
if ($Status.Done) { return }
$window = [Windows.Markup.XamlReader]::Parse(@'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
    Title="DeepSeek + Strata" Width="332" Height="119" Background="#172239"
    ShowActivated="False" ShowInTaskbar="False" WindowStyle="None" ResizeMode="NoResize"
    WindowStartupLocation="Manual" Topmost="True" Foreground="White" Cursor="Hand">
  <StackPanel Margin="18,12">
    <TextBlock FontSize="16" FontWeight="SemiBold" Text="DeepSeek + Strata"/>
    <TextBlock Name="Phase" Margin="0,7,0,0" FontSize="14"/>
    <ProgressBar Height="3" Margin="0,10" IsIndeterminate="True" Foreground="#6EDBD5" Background="#365171" BorderThickness="0"/>
    <TextBlock FontSize="12" Foreground="#CDDBF3" Text="就绪后自动打开浏览器  ·  点击此处隐藏提示"/>
  </StackPanel>
</Window>
'@)
$area = [Windows.SystemParameters]::WorkArea
$window.Left = $area.Right - $window.Width - 20
$window.Top = $area.Bottom - $window.Height - 20
$label = $window.FindName('Phase')
$window.Add_MouseLeftButtonUp({ $window.Close() })
$window.Add_ContentRendered({ $Status.Shown = $true })
$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(300)
$refresh = {
    if ($Status.Done) { $window.Close(); return }
    $step = if ($Status.Phase -eq 'web') { '正在打开本地聊天界面' } else { '正在连接本地模型服务' }
    $label.Text = '{0}  ·  {1} 秒' -f $step, [int][Math]::Floor($Status.Clock.Elapsed.TotalSeconds)
}
$timer.Add_Tick($refresh)
if ($Status.Done) { return }
try {
    & $refresh
    $timer.Start()
    if (!$Status.Done) {
        $window.Add_Closed({ $window.Dispatcher.InvokeShutdown() })
        $window.Show()
        [Windows.Threading.Dispatcher]::Run()
    }
} finally { $timer.Stop() }
