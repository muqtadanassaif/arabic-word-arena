import { Switch, Route, Router as WouterRouter } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "./components/ThemeProvider";
import { GameProvider } from "./context/GameContext";
import { SocketProvider } from "./context/SocketContext";

import Home from "./pages/Home";
import CreateRoom from "./pages/CreateRoom";
import JoinRoom from "./pages/JoinRoom";
import Lobby from "./pages/Lobby";
import Game from "./pages/Game";
import Review from "./pages/Review";
import Results from "./pages/Results";
import Winner from "./pages/Winner";
import NotFound from "@/pages/not-found";
import CountdownOverlay from "./components/CountdownOverlay";

const queryClient = new QueryClient();

function Router() {
  return (
    <Switch>
      <Route path="/" component={Home} />
      <Route path="/create" component={CreateRoom} />
      <Route path="/join" component={JoinRoom} />
      <Route path="/lobby/:code" component={Lobby} />
      <Route path="/game/:code" component={Game} />
      <Route path="/review/:code" component={Review} />
      <Route path="/results/:code" component={Results} />
      <Route path="/winner/:code" component={Winner} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider defaultTheme="dark">
        <GameProvider>
          <SocketProvider>
            <TooltipProvider>
              <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
                <Router />
              </WouterRouter>
              <Toaster />
              <CountdownOverlay />
            </TooltipProvider>
          </SocketProvider>
        </GameProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

export default App;
