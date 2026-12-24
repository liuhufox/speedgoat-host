function varargout=sg_mock_target(action,varargin)
persistent state params start_clock
switch action
    case 'reset'
        state='stopped'; params=containers.Map('KeyType','char','ValueType','any');
    case 'load'
        params=containers.Map('KeyType','char','ValueType','any');
        list=varargin{1};
        for i=1:numel(list)
            p=list(i);
            params([p.blockname '#' p.paramname])=zeros(p.nrows,p.ncols);
        end
    case 'get'
        varargout{1}=params(varargin{1});
    case 'set'
        params(varargin{1})=varargin{2};
    case 'start'
        state='running';start_clock=tic;
    case 'status'
        varargout{1}=state;
    case 'sample'
        t=toc(start_clock);
        varargout={t,500*min(1,t/0.08)};
    case 'stop'
        state='stopped';
    otherwise
        error('Unknown mock operation');
end
end
