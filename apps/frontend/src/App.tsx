/**
 * Application routes.
 *
 * Three screens, and the interview id in the URL is what ties them together —
 * it is created on the first screen and carried through to the last, so a
 * refresh mid-interview lands the user back in the right place.
 */
// Relative path rather than the bare "styles/globals.css": that form only
// resolved through the tsconfig `baseUrl` setting, which is easy to break.
import "../styles/globals.css";
import { BrowserRouter, Routes, Route } from "react-router";
import { Toaster } from "sonner";
import { Form } from "./components/Form";
import { Interview } from "./components/Interview";
import { Result } from "./components/Result";

export function App() {
    return (
        <BrowserRouter>
            <Routes>
                {/* Enter a GitHub profile; creates the interview */}
                <Route path="/" element={<Form />} />
                {/* The live voice call */}
                <Route path="/interview/:interviewId" element={<Interview />} />
                {/* Score, feedback and full transcript */}
                <Route path="/result/:interviewId" element={<Result />} />
            </Routes>
            {/* Toast host for error messages raised anywhere in the tree */}
            <Toaster position="bottom-left" />
        </BrowserRouter>
    );
}

export default App;
